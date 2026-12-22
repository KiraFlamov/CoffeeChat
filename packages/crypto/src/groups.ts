import { equals, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  ApprovedDeviceSchema,
  DeviceBindingSchema,
  type ApprovedDevice,
  type DeviceBinding,
} from '@coffeechat/proto/coffeechat/v1/auth_pb';
import {
  GroupAction,
  GroupChangeSchema,
  GroupCommitContextSchema,
  GroupWelcomeSchema,
  type GroupWelcome,
  type GroupService,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import type { Client } from '@connectrpc/connect';
import * as m from 'ts-mls';
import {
  matches,
  memberContext,
  read,
  self,
  suite,
  verifiedPeer,
  type PackageKeys,
} from './direct';
import { joinWithOwner } from './group-welcome';
import { decode, digest, encode, hex } from './protocol';
import type { Identity } from './vault';

export interface Room {
  work?: import('./room-sync').Work;
  group: string;
  joinId: string;
  joinSeq: string;
  cursor: string;
  epoch: string;
  owner: string;
  members: { device: string; joinId: string; approval: string }[];
  state: string;
  welcomeHash?: string;
}

export function groupList(d: Identity) {
  const latest = new Map((d.groups ?? []).map((r) => [r.group, r]));
  return Array.from(latest.values(), ({ group, joinId, owner, members }) => ({
    group,
    joinId,
    owner,
    members: members.map((m) => m.device),
  }));
}

export function checkRoster(members: DeviceBinding[]) {
  const keys = members.flatMap((b) => [hex(b.loginKey), hex(b.mlsKey)]);
  if (
    members.length < 2 ||
    members.length > 10 ||
    new Set(keys).size !== keys.length ||
    new Set(members.map((b) => hex(b.userId))).size !== members.length ||
    members.some((b, i) => hex(members[i - 1]?.deviceId ?? new Uint8Array()) >= hex(b.deviceId))
  )
    throw Error('invalid roster');
}

export function room(
  state: m.ClientState,
  me: DeviceBinding,
  devices: ApprovedDevice[],
  item: Pick<GroupWelcome, 'groupId' | 'commitId' | 'ownerDevice' | 'epoch' | 'joinSeq'>,
  joins: Uint8Array[],
): Room {
  const leaves = m.getGroupMembers(state);
  const own = m.getOwnLeafNode(state);
  if (
    state.groupActiveState.kind !== 'active' ||
    state.groupContext.cipherSuite !== 1 ||
    state.groupContext.epoch !== item.epoch ||
    hex(state.groupContext.groupId) !== hex(item.groupId) ||
    leaves.length !== devices.length ||
    !matches(own.credential, own.signaturePublicKey, me)
  )
    throw Error('invalid state');
  const members = devices.map((device, i) => {
    const b = device.binding,
      join = joins[i];
    if (
      !b ||
      join?.length !== 16 ||
      !leaves.some((l) => matches(l.credential, l.signaturePublicKey, b))
    )
      throw Error('invalid tree');
    return {
      device: hex(b.deviceId),
      joinId: hex(join),
      approval: encode(toBinary(ApprovedDeviceSchema, device)),
    };
  });
  return {
    group: hex(item.groupId),
    joinId: hex(item.commitId),
    owner: hex(item.ownerDevice),
    members,
    epoch: String(item.epoch),
    joinSeq: String(item.joinSeq),
    cursor: String(item.joinSeq),
    state: encode(m.encode(m.clientStateEncoder, state)),
  };
}

async function acceptGroup(
  d: Identity,
  item: GroupWelcome,
  keys: PackageKeys,
  admin: string,
  fp: Uint8Array,
) {
  const me = self(d);
  const ctx = fromBinary(GroupCommitContextSchema, item.context);
  const change = fromBinary(GroupChangeSchema, ctx.change);
  const creating = change.action === GroupAction.CREATE;
  const n = item.devices.length;
  if (
    n < 2 ||
    n > 10 ||
    item.groupId.length !== 16 ||
    item.commitId.length !== 16 ||
    hex(ctx.messageId) !== hex(item.commitId) ||
    ctx.leave ||
    change.targetDevice.length ||
    hex(change.ownerAfter) !== hex(item.ownerDevice) ||
    change.membersAfter.length !== n ||
    change.joinIdsAfter.length !== n ||
    (creating
      ? item.epoch !== 1n || item.joinSeq !== 1n
      : change.action !== GroupAction.ADD || item.epoch < 2n || item.joinSeq < item.epoch) ||
    ctx.additions.length !== (creating ? n - 1 : 1) ||
    change.packageRefs.length !== ctx.additions.length
  )
    throw Error('invalid context');
  const members = await Promise.all(item.devices.map((dev) => verifiedPeer(dev, admin, fp)));
  checkRoster(members);
  const owner = members.find((b) => hex(b.deviceId) === hex(item.ownerDevice));
  const mine = members.findIndex((b) => equals(DeviceBindingSchema, b, me));
  if (!owner || mine < 0 || owner === members[mine]) throw Error('invalid owner');
  let next = 0;
  for (const [i, b] of members.entries()) {
    const added = creating ? b !== owner : i === mine;
    const device = item.devices[i],
      addition = ctx.additions[next];
    if (
      !change.membersAfter[i] ||
      !change.joinIdsAfter[i] ||
      hex(change.membersAfter[i]) !== hex(b.deviceId) ||
      (hex(change.joinIdsAfter[i]) === hex(item.commitId)) !== (creating || added)
    )
      throw Error('invalid membership');
    if (!added) continue;
    const ref = change.packageRefs[next];
    if (
      !device ||
      !addition ||
      !equals(ApprovedDeviceSchema, device, addition) ||
      !ref ||
      ref.length !== 32 ||
      (i === mine && encode(ref) !== keys.ref)
    )
      throw Error('invalid addition');
    next++;
  }
  const msg = read(m.mlsMessageDecoder, item.welcome);
  const refs = change.packageRefs.map(encode);
  if (
    msg.version !== m.protocolVersions.mls10 ||
    msg.wireformat !== m.wireformats.mls_welcome ||
    new Set(refs).size !== refs.length ||
    msg.welcome.secrets.length !== refs.length ||
    msg.welcome.secrets
      .map((s) => encode(s.newMember))
      .sort()
      .join() !== refs.sort().join()
  )
    throw Error('invalid packages');
  const cs = await suite();
  const keyPackage = read(m.keyPackageDecoder, decode(keys.data));
  if (encode(await m.makeKeyPackageRef(keyPackage, cs.hash)) !== keys.ref)
    throw Error('invalid package');
  const state = await joinWithOwner(
    {
      context: memberContext(cs, members),
      welcome: msg.welcome,
      keyPackage,
      privateKeys: read(m.privateKeyPackageDecoder, decode(keys.secret)),
    },
    owner.mlsKey,
    item.context,
  );
  return room(state, me, item.devices, item, change.joinIdsAfter);
}

export type Options = () => { headers: { Authorization: string } };
export async function inbox(
  d: Identity,
  rpc: Pick<Client<typeof GroupService>, 'readGroupWelcomes' | 'ackGroupWelcome'>,
  admin: string,
  fp: Uint8Array,
  options: Options,
  save: () => Promise<void>,
) {
  let warning = false;
  let pageToken: Uint8Array = new Uint8Array();
  const seen = new Set<string>();
  do {
    if (seen.size >= 20 || seen.has(encode(pageToken))) return true;
    seen.add(encode(pageToken));
    const page = await rpc.readGroupWelcomes({ pageToken }, options());
    pageToken = page.nextPageToken;
    for (const item of page.items) {
      const { groupId, commitId } = item;
      const group = hex(groupId),
        joinId = hex(commitId),
        ref = encode(item.packageRef);
      const previous = d.groups?.filter((r) => r.group === group) ?? [];
      const existing = previous.find((r) => r.joinId === joinId);
      let joined: Room | undefined;
      try {
        const hash = encode(await digest(toBinary(GroupWelcomeSchema, item)));
        if (existing) {
          if (existing.welcomeHash !== hash) throw Error('changed welcome');
        } else {
          const keys = d.direct?.packages.find((k) => k.ref === ref);
          const last = previous.at(-1);
          if (
            !keys ||
            d.direct?.chats.some((c) => c.group === group) ||
            (last && (item.epoch <= BigInt(last.epoch) || item.joinSeq <= BigInt(last.cursor)))
          )
            throw Error('invalid join');
          joined = await acceptGroup(d, item, keys, admin, fp);
          joined.welcomeHash = hash;
        }
      } catch {
        warning = true;
        continue;
      }
      if (joined) {
        if (!d.direct) throw Error('missing packages');
        (d.groups ??= []).push(joined);
        const packages = d.direct.packages;
        d.direct.packages = packages.filter((k) => k.ref !== ref);
        // Одна запись vault. При ошибке прерываем проход до любого ACK.
        try {
          await save();
        } catch (e) {
          d.groups.pop();
          d.direct.packages = packages;
          throw e;
        }
      }
      try {
        await rpc.ackGroupWelcome({ groupId, commitId }, options());
      } catch {
        warning = true;
      }
    }
  } while (pageToken.length);
  return warning;
}
