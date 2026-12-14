import { DirectoryService } from '@coffeechat/proto/coffeechat/v1/directory_pb';
import { createClient, Code, ConnectError } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import type { Identity } from './vault';
import type { AuthConfig } from './auth';
import {
  accept,
  generatePackage,
  initiate,
  self,
  suite,
  verifiedPeer,
  type DirectData,
} from './direct';
import { encode, decode, hex } from './protocol';

export function id(value: string) {
  if (!/^[a-f0-9]{32}$/.test(value)) throw Error('invalid');
  return Uint8Array.from(value.match(/../g) ?? [], (s) => parseInt(s, 16));
}

export async function synchronize(
  d: Identity,
  config: AuthConfig,
  fp: Uint8Array,
  options: () => { headers: { Authorization: string } },
  save: () => Promise<void>,
  peer?: string,
) {
  const rpc = createClient(
    DirectoryService,
    createConnectTransport({
      baseUrl: config.apiUrl,
      useBinaryFormat: true,
      defaultTimeoutMs: 12000,
    }),
  );
  const data: DirectData = (d.direct ??= { packages: [], chats: [] });
  let warning = false;
  const { items } = await rpc.readWelcomes({}, options());
  for (const item of items) {
    const ref = encode(item.packageRef);
    const existing = data.chats.find((c) => c.group === hex(item.groupId));
    let joined;
    try {
      const sender = await verifiedPeer(item.sender, config.adminKey, fp);
      if (existing) {
        if (existing.peer !== hex(sender.deviceId) || existing.ref !== ref) throw Error('invalid');
      } else {
        const keys = data.packages.find((k) => k.ref === ref);
        if (!keys) throw Error('invalid');
        joined = await accept(d, sender, item, keys);
      }
    } catch {
      warning = true;
      continue;
    }
    if (joined) {
      data.chats.push(joined);
      data.packages = data.packages.filter((k) => k.ref !== ref);
      await save();
    }
    // После потери ACK повторная доставка не требует уже уничтоженного ключа.
    try {
      await rpc.ackWelcome({ groupId: item.groupId }, options());
    } catch {
      warning = true;
    }
  }
  const now = Date.now() / 1000;
  const live = data.packages.filter((k) => k.expires > now + 5);
  const publish = async () =>
    rpc.publishKeyPackages(
      {
        packages: live.map((k) => ({
          packageRef: decode(k.ref),
          data: decode(k.data),
          expiresUnix: BigInt(k.expires),
        })),
      },
      options(),
    );
  const fill = async (count: number) => {
    const cs = await suite();
    data.packages = data.packages.filter(
      (k) => k.expires > now - 86400 || items.some((item) => encode(item.packageRef) === k.ref),
    );
    for (let i = 0; i < count; i++) {
      const keys = await generatePackage(d, cs);
      data.packages.push(keys);
      live.push(keys);
    }
    await save();
  };
  if (live.length < 10) await fill(10 - live.length);
  let { available } = await publish();
  if (available < 10 && live.length < 20) {
    await fill(Math.min(10 - available, 20 - live.length));
    available = (await publish()).available;
  }
  async function send() {
    const pending = data.outgoing;
    if (!pending) return;
    const request = { recipientId: id(pending.peer), requestId: decode(pending.request) };
    if (!pending.prepared) {
      const result = await rpc.claimKeyPackage(request, options());
      try {
        const recipient = await verifiedPeer(result.device, config.adminKey, fp);
        if (hex(recipient.deviceId) !== pending.peer || !result.keyPackage) throw Error('invalid');
        pending.prepared = await initiate(d, recipient, result.keyPackage);
      } catch {
        delete data.outgoing;
        await save();
        throw Error('invalid');
      }
      await save();
    }
    const { chat, commit, welcome } = pending.prepared;
    await rpc.createDirectChat(
      {
        ...request,
        groupId: id(chat.group),
        packageRef: decode(chat.ref),
        commit: decode(commit),
        welcome: decode(welcome),
      },
      options(),
    );
    data.chats.push(chat);
    delete data.outgoing;
    await save();
  }
  let unavailable = false;
  try {
    await send();
    if (peer && !data.chats.some((c) => c.peer === peer)) {
      if (hex(self(d).deviceId) === peer) throw Error('invalid');
      id(peer);
      data.outgoing = { peer, request: encode(crypto.getRandomValues(new Uint8Array(16))) };
      await save();
      await send();
    }
  } catch (e) {
    if (!(e instanceof ConnectError) || e.code !== Code.FailedPrecondition) throw e;
    delete data.outgoing;
    await save();
    unavailable = true;
  }
  return {
    available,
    warning,
    unavailable,
    chats: data.chats.map(({ peer, group }) => ({ peer, group })),
  };
}
