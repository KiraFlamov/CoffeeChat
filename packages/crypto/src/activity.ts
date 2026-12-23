import {
  ActivityService,
  type OnlineSnapshot,
  type TypingHint,
} from '@coffeechat/proto/coffeechat/v1/activity_pb';
import { createClient, Code, ConnectError, type Transport } from '@connectrpc/connect';
import { hex, id } from './protocol';
import type { Identity } from './vault';

type Options = () => { headers: { Authorization: string } };
type Privacy = NonNullable<Identity['privacy']>;
export type Patch = { online?: boolean; typing?: boolean };
const request = () => hex(crypto.getRandomValues(new Uint8Array(16)));
export class Activity {
  private cachedRevision: string | undefined;
  invalidate() {
    this.cachedRevision = undefined;
  }
  online = false;
  typing = false;
  push = false;
  key = new Uint8Array();
  subscription = '';
  get backgroundPush() {
    return this.push && !!this.subscription;
  }
  async changePush(
    transport: Transport,
    options: Options,
    change: { unbind: string } | { endpoint: string; p256dh: Uint8Array; auth: Uint8Array },
  ) {
    const rpc = createClient(ActivityService, transport);
    this.invalidate();
    const current = await rpc.readSettings({}, options());
    if ('unbind' in change) {
      if (!current.subscriptionId.length) {
        this.subscription = '';
        return;
      }
      if (hex(current.subscriptionId) !== change.unbind) throw Error('changed');
    } else if (
      !this.push ||
      hex(current.applicationServerKey) !== hex(this.key) ||
      hex(current.subscriptionId) !== this.subscription
    )
      throw Error('changed');
    const result = await rpc.updateSettings(
      {
        revision: current.revision,
        requestId: id(request()),
        subscription:
          'unbind' in change
            ? { case: 'unbindId', value: id(change.unbind) }
            : { case: 'bind', value: change },
      },
      options(),
    );
    this.subscription = hex(result.subscriptionId);
  }
  group = '';
  epoch = '';
  next = 0;
  private until = 0;
  private seen: string[] = [];
  private writers = new Map<string, number>();
  private lastTyping = 0;
  clear() {
    this.until = 0;
    this.seen = [];
    this.writers.clear();
  }
  select(group: string, epoch: string) {
    if (this.group !== group || this.epoch !== epoch) this.clear();
    this.group = group;
    this.epoch = epoch;
  }
  query(groups: string[]) {
    if (!this.online || !this.group || this.next > Date.now() || !groups.includes(this.group))
      return undefined;
    this.next = Date.now() + 180000;
    return id(this.group);
  }
  snapshot(s: OnlineSnapshot | undefined) {
    if (
      !s ||
      hex(s.groupId) !== this.group ||
      String(s.epoch) !== this.epoch ||
      s.deviceIds.length > 9
    )
      return;
    this.seen = s.deviceIds.map(hex);
    this.until = Date.now() + 190000;
  }
  hint(h: TypingHint) {
    if (
      hex(h.groupId) !== this.group ||
      String(h.epoch) !== this.epoch ||
      h.senderDevice.length !== 16
    )
      return;
    const key = hex(h.senderDevice);
    if (!this.writers.has(key) && this.writers.size >= 9) return;
    this.writers.set(key, Math.min(Number(h.expiresUnixMs), Date.now() + 6000));
  }
  received(group: string, epoch: bigint, author: string) {
    if (group === this.group && String(epoch) === this.epoch) this.writers.delete(author);
  }
  status() {
    const now = Date.now();
    for (const [key, until] of this.writers) if (until <= now) this.writers.delete(key);
    return {
      group: this.group,
      epoch: this.epoch,
      online: this.until > now ? this.seen : [],
      typing: [...this.writers.keys()],
    };
  }
  async send(group: string, epoch: string, join: string, transport: Transport, options: Options) {
    if (
      !this.typing ||
      group !== this.group ||
      epoch !== this.epoch ||
      Date.now() - this.lastTyping < 5000
    )
      return;
    this.lastTyping = Date.now();
    await createClient(ActivityService, transport).setTyping(
      { groupId: id(group), epoch: BigInt(epoch), joinId: join ? id(join) : new Uint8Array() },
      { ...options(), timeoutMs: 2000 },
    );
  }
  async settings(
    i: Identity,
    save: () => Promise<void>,
    transport: Transport,
    options: Options,
    connected: boolean,
    patch?: Patch,
  ) {
    const rpc = createClient(ActivityService, transport);
    const local = i.privacy;
    if (patch && local) {
      const changes = { ...local.pending, ...patch, request: request() };
      i.privacy = {
        ...local,
        online: patch.online ?? local.online,
        typing: patch.typing ?? local.typing,
        pending: changes,
      };
      if (patch.typing === false) this.typing = false;
      await save();
    }
    const state = () => ({
      online: i.privacy?.online ?? false,
      typing: i.privacy?.typing ?? false,
      pending: !!i.privacy?.pending,
      publicKey: this.key,
      subscription: this.subscription,
      onlineAvailable: this.online,
      typingAvailable: this.supportsTyping,
    });
    if (!connected) return state();
    // A replacement socket keeps the same HTTP session. Never skip a pending privacy change.
    if (!patch && !local?.pending && this.cachedRevision === (local?.revision ?? '0'))
      return state();
    this.invalidate();
    try {
      const current = await rpc.readSettings({}, options());
      this.online = current.onlineAvailable;
      this.supportsTyping = current.typingAvailable;
      this.push = current.applicationServerKey.length === 65;
      this.key = new Uint8Array(current.applicationServerKey);
      this.subscription = hex(current.subscriptionId);
      const prior = i.privacy;
      let pending = prior?.pending;
      if (!pending && current.revision === 0n && (this.online || this.supportsTyping)) {
        pending = {
          online: prior?.online ?? true,
          typing: prior?.typing ?? true,
          request: request(),
        };
      }
      let next: Privacy = {
        revision: String(current.revision),
        online: current.showOnline,
        typing: current.showTyping,
      };
      if (pending) {
        const conflict = prior && BigInt(prior.revision) !== current.revision;
        // Never overwrite another tab's later restriction with a delayed opt-in.
        const online = conflict && pending.online ? undefined : pending.online;
        const typing = conflict && pending.typing ? undefined : pending.typing;
        if (
          (online !== undefined && online !== next.online) ||
          (typing !== undefined && typing !== next.typing)
        ) {
          const updated = await rpc.updateSettings(
            {
              revision: current.revision,
              requestId: id(conflict ? request() : pending.request),
              showOnline: online,
              showTyping: typing,
            },
            options(),
          );
          next = {
            revision: String(updated.revision),
            online: online ?? next.online,
            typing: typing ?? next.typing,
          };
        }
      }
      if (
        (prior || this.online || this.supportsTyping || current.revision > 0n) &&
        JSON.stringify(prior) !== JSON.stringify(next)
      ) {
        i.privacy = next;
        await save();
      }
      this.typing = this.supportsTyping && next.typing;
      this.cachedRevision = next.revision;
    } catch (error) {
      this.typing = false;
      if (
        error instanceof ConnectError &&
        [Code.Unimplemented, Code.NotFound].includes(error.code)
      ) {
        this.online = this.supportsTyping = this.push = false;
        this.key = new Uint8Array();
        this.subscription = '';
        this.clear();
      } else if (!i.privacy?.pending) throw error;
    }
    return state();
  }
  private supportsTyping = false;
}
