import { create, fromBinary, toBinary, equals } from '@bufbuild/protobuf';
import {
  GroupService,
  CommitGroupRequestSchema,
  RequestLeaveRequestSchema,
  CloseGroupRequestSchema,
  type RequestLeaveRequest,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import { DirectoryService } from '@coffeechat/proto/coffeechat/v1/directory_pb';
import {
  EntryKind,
  EnvelopeSchema,
  JournalService,
  type GroupDelta,
  type JournalEntry,
} from '@coffeechat/proto/coffeechat/v1/journal_pb';
import { Code, ConnectError, createClient, type Transport } from '@connectrpc/connect';
import * as m from 'ts-mls';
import { read, self, suite, memberContext } from './direct';
import {
  type Action,
  type Feed,
  project,
  serialize,
  parse,
  aad,
  boundary,
  authorize,
  receipts,
  receiptDeadline,
} from './events';
import type { Room } from './groups';
import { decode, encode, hex, id, digest } from './protocol';
import { signLeave } from './group-leave';
import {
  applyChange,
  prepareChange,
  random,
  audience,
  stateOf,
  savedState,
  binding,
  sender,
  type Change,
  type Security,
  type Added,
} from './transition';
import type { Identity } from './vault';

interface Draft {
  action: Action;
  key: string;
  audience: string;
  frame?: string;
}
export interface Work {
  feed: Feed;
  queue: Draft[];
  rotated: number;
  confirmed?: string;
  pending?: Awaited<ReturnType<typeof prepareChange>>;
  claim?: { target: string; request: string };
  leave?: string;
  close?: string;
  ended?: boolean;
  blocked?: string[];
  conflict?: boolean;
}
export function work(r: Room): Work {
  return (r.work ??= { feed: { posts: [], floor: r.joinSeq }, queue: [], rotated: 0 });
}
export function nextReceipt(rooms: Room[] = []) {
  let deadline = Infinity;
  // Only the latest interval for a rejoined group can send a receipt.
  for (const r of new Map(rooms.map((room) => [room.group, room])).values()) {
    const w = r.work;
    if (!w || w.ended || w.leave || w.close || w.blocked?.length) continue;
    deadline = Math.min(deadline, receiptDeadline(w.feed, r.members.length));
  }
  return deadline;
}
export function current(d: Identity, group: string) {
  const r = d.groups?.filter((r) => r.group === group).at(-1);
  if (!r) throw Error('missing');
  return r;
}
export function enqueueRoom(d: Identity, r: Room, action: Action, confirmed?: string) {
  const w = work(r),
    people = audience(r);
  if (confirmed !== undefined && confirmed !== people.join()) throw Error('changed');
  if (w.ended || w.leave || w.close || w.blocked?.length) throw Error('inactive');
  authorize(w.feed, action, hex(self(d).deviceId), r.owner, people, confirmed);
  const key = hex(random());
  w.queue.push({ key, action, audience: people.join() });
  return key;
}
export function decide(d: Identity, r: Room, key: string, confirm?: string) {
  const w = work(r),
    item = w.queue.find((v) => v.key === key);
  if (!item || item.frame) throw Error('draft');
  if (confirm !== undefined) {
    if (confirm !== audience(r).join()) throw Error('changed');
    enqueueRoom(d, r, item.action, confirm);
  }
  w.queue = w.queue.filter((v) => v !== item);
}
export function views(d: Identity) {
  const rooms = d.groups ?? [];
  return Array.from(new Map(rooms.map((r) => [r.group, r])).values(), (r) => {
    const w = work(r),
      people = audience(r).join();
    return {
      group: r.group,
      owner: r.owner,
      members: r.members.map((m) => m.device),
      people,
      title: w.feed.title,
      avatars: w.feed.avatars ?? {},
      names: w.feed.names ?? {},
      posts: rooms.filter((v) => v.group === r.group).flatMap((v) => work(v).feed.posts),
      drafts: w.queue
        .filter((q) => q.action.kind !== 'receipt')
        .map((q) => ({ key: q.key, action: q.action, changed: q.audience !== people && !q.frame })),
      pending: w.pending?.change,
      blocked: w.blocked ?? [],
      ended: w.ended,
      leaving: !!w.leave || !!w.close,
      conflict: w.conflict,
      epoch: r.epoch,
    };
  });
}
export async function seal(d: Identity, r: Room, item: Draft) {
  const messageId = id(item.key);
  const result = await m.createApplicationMessage({
    context: memberContext(await suite(), r.members.map(binding)),
    state: stateOf(r),
    authenticatedData: aad(messageId),
    message: serialize(item.action),
  });
  r.state = savedState(result.newState);
  item.frame = encode(
    toBinary(
      EnvelopeSchema,
      create(EnvelopeSchema, {
        groupId: id(r.group),
        messageId,
        senderDevice: self(d).deviceId,
        epoch: BigInt(r.epoch),
        kind: EntryKind.APPLICATION,
        mlsMessage: m.encode(m.mlsMessageEncoder, result.message),
      }),
    ),
  );
}
export async function receiveRoom(
  d: Identity,
  r: Room,
  security: Security,
  entry: JournalEntry,
  activity?: import('./activity').Activity,
) {
  const w = work(r),
    e = entry.envelope,
    me = hex(self(d).deviceId);
  if (
    entry.seq !== BigInt(r.cursor) + 1n ||
    !e ||
    hex(e.groupId) !== r.group ||
    e.messageId.length !== 16 ||
    e.epoch !== BigInt(r.epoch)
  )
    throw Error('gap');
  const actor = hex(e.senderDevice),
    own = actor === me;
  if (e.kind === EntryKind.COMMIT) {
    const before = audience(r).join();
    if (own) {
      if (!w.pending) throw Error('unknown');
      const original = fromBinary(CommitGroupRequestSchema, decode(w.pending.request)).envelope;
      if (!original || !equals(EnvelopeSchema, original, e)) throw Error('changed');
      Object.assign(r, w.pending.next);
    } else {
      const next = await applyChange(d, r, security, e);
      Object.assign(r, next);
      if (w.pending) w.conflict = true;
    }
    delete w.pending;
    delete w.claim;
    w.rotated = w.feed.posts.length;
    if (before !== audience(r).join()) {
      boundary(w.feed, String(entry.seq));
      if (w.feed.names)
        for (const key of Object.keys(w.feed.names)) {
          if (
            !r.members.some(
              (m) => m.device === key && before.split(',').includes(key + ':' + m.joinId),
            )
          )
            Reflect.deleteProperty(w.feed.names, key);
        }
      w.queue = w.queue.filter(
        (q) => q.action.kind === 'text' || q.action.kind === 'edit' || q.frame,
      );
    }
  } else if (e.kind === EntryKind.APPLICATION) {
    let action: Action | undefined;
    if (own) {
      if (w.feed.cancelled?.length) {
        const n = w.feed.cancelled.indexOf(encode(await digest(toBinary(EnvelopeSchema, e))));
        if (n >= 0) {
          w.feed.cancelled.splice(n, 1);
          r.cursor = String(entry.seq);
          return;
        }
      }
      const draft = w.queue[0];
      if (!draft || draft.frame !== encode(toBinary(EnvelopeSchema, e))) throw Error('unknown');
      action = draft.action;
      w.queue.shift();
    } else {
      const state = stateOf(r),
        message = read(m.mlsMessageDecoder, e.mlsMessage);
      if (
        message.version !== m.protocolVersions.mls10 ||
        message.wireformat !== m.wireformats.mls_private_message ||
        message.privateMessage.contentType !== m.contentTypes.application
      )
        throw Error('application');
      const result = await m.processMessage({
        context: memberContext(await suite(), r.members.map(binding)),
        state,
        message,
      });
      if (result.kind !== 'applicationMessage' || hex(result.aad) !== hex(aad(e.messageId)))
        throw Error('aad');
      sender(r, state, result.senderLeafIndex, actor);
      action = parse(result.message);
      r.state = savedState(result.newState);
    }
    project(w.feed, action, hex(e.messageId), entry.seq, actor, r.owner, audience(r), me);
    if (action?.kind === 'text') activity?.received(r.group, e.epoch, actor);
  } else throw Error('kind');
  r.cursor = String(entry.seq);
}

export async function depart(d: Identity, r: Room, fp: Uint8Array) {
  const w = work(r),
    me = self(d),
    groupId = id(r.group);
  if (
    w.ended ||
    w.leave ||
    w.close ||
    w.pending ||
    w.queue.some((q) => q.action.kind !== 'receipt')
  )
    throw Error('busy');
  if (r.owner === hex(me.deviceId)) {
    if (r.members.length !== 1) throw Error('transfer');
    w.close = encode(
      toBinary(
        CloseGroupRequestSchema,
        create(CloseGroupRequestSchema, {
          groupId,
          requestId: random(),
          expectedEpoch: BigInt(r.epoch),
        }),
      ),
    );
  } else {
    const login = await crypto.subtle.importKey('jwk', d.login, 'Ed25519', false, ['sign']);
    w.leave = encode(
      toBinary(
        RequestLeaveRequestSchema,
        await signLeave(fp, groupId, me.deviceId, id(r.joinId), login),
      ),
    );
  }
}

export interface SnapshotPage {
  join: string;
  after: string;
  last: bigint;
  delta: GroupDelta;
}

export async function pollRooms(
  rooms: Room[],
  transport: Transport,
  options: () => { headers: { Authorization: string } },
  activity?: import('./activity').Activity,
) {
  const journal = createClient(JournalService, transport);
  const pages = new Map<string, SnapshotPage>();
  for (let start = 0; start < rooms.length; start += 12) {
    const batch = rooms.slice(start, start + 12);
    const onlineGroupId = activity?.query(batch.map((v) => v.group));
    const result = await journal.checkJournals(
      {
        ...(onlineGroupId ? { onlineGroupId } : {}),
        groupIds: batch.map((r) => id(r.group)),
        progress: batch.map((r) => ({ joinId: id(r.joinId), afterSeq: BigInt(r.cursor) })),
      },
      options(),
    );
    activity?.snapshot(result.online);
    // Older servers only return lastSeqs. A new invitation can supersede an interval.
    if (
      result.hasGroupWelcomes ||
      result.deltas.length !== batch.length ||
      result.lastSeqs.length !== batch.length
    )
      return;
    batch.forEach((r, i) => {
      const delta = result.deltas[i],
        last = result.lastSeqs[i];
      if (delta && last !== undefined)
        pages.set(r.group, { join: r.joinId, after: r.cursor, last, delta });
    });
  }
  return pages;
}

export async function syncRoom(
  d: Identity,
  r: Room,
  security: Security,
  transport: Transport,
  options: () => { headers: { Authorization: string } },
  save: () => Promise<void>,
  intent?: Change & { people: string; epoch: string },
  snapshot?: SnapshotPage,
  activity?: import('./activity').Activity,
) {
  const w = work(r),
    groupId = id(r.group),
    joinId = id(r.joinId),
    me = hex(self(d).deviceId);
  if (w.ended) return;
  const groups = createClient(GroupService, transport),
    journal = createClient(JournalService, transport);
  if (w.leave || w.close) {
    if (w.leave)
      await groups.requestLeave(fromBinary(RequestLeaveRequestSchema, decode(w.leave)), options());
    if (w.close) {
      try {
        await groups.closeGroup(fromBinary(CloseGroupRequestSchema, decode(w.close)), options());
      } catch (e) {
        if (e instanceof ConnectError && [Code.Aborted, Code.FailedPrecondition].includes(e.code)) {
          delete w.close;
          await save();
        }
        throw e;
      }
    }
    w.ended = true;
    delete w.leave;
    delete w.close;
    await save();
    return;
  }
  async function catchUp() {
    for (;;) {
      const page = await journal.readJournal(
        { groupId, joinId, afterSeq: BigInt(r.cursor) },
        options(),
      );
      if (!page.entries.length && page.hasMore) throw Error('gap');
      for (const entry of page.entries) await receiveRoom(d, r, security, entry, activity);
      if (page.entries.length) await save();
      if (!page.hasMore) return;
    }
  }
  async function status() {
    const info = await groups.getGroupState({ groupId }, options());
    if (hex(info.joinId) !== r.joinId || String(info.joinSeq) !== r.joinSeq) throw Error('join');
    if (info.lastSeq > BigInt(r.cursor)) await catchUp();
    if (
      info.lastSeq !== BigInt(r.cursor) ||
      String(info.epoch) !== r.epoch ||
      hex(info.ownerDevice) !== r.owner ||
      info.eventVersion !== 2
    )
      throw Error('retry');
    const blocked = info.pendingRemovals.map(hex);
    const roster = [
      ...blocked,
      ...info.devices.map((v) => hex(v.binding?.deviceId ?? new Uint8Array())),
    ].sort();
    if (roster.join() !== r.members.map((v) => v.device).join()) throw Error('roster');
    if (w.blocked?.join() !== blocked.join()) {
      w.blocked = blocked;
      await save();
    }
    return info;
  }
  async function checkState() {
    const delta = snapshot?.delta,
      page = delta?.page;
    // A different tab can advance this room between the poll and the vault lock.
    // Membership changes, incomplete pages and pending leaves always need a full check.
    if (
      snapshot &&
      delta &&
      page &&
      !intent &&
      !w.pending &&
      w.blocked?.length === 0 &&
      !delta.pendingRemoval &&
      snapshot.join === r.joinId &&
      snapshot.after === r.cursor &&
      !page.hasMore &&
      snapshot.last === BigInt(r.cursor) + BigInt(page.entries.length) &&
      String(delta.epoch) === r.epoch &&
      hex(delta.ownerDevice) === r.owner &&
      page.entries.every((e) => e.envelope?.kind === EntryKind.APPLICATION)
    ) {
      for (const entry of page.entries) await receiveRoom(d, r, security, entry, activity);
      if (page.entries.length) await save();
      return { pendingLeaves: [], pendingRemovals: [] };
    }
    return status();
  }
  let info;
  try {
    info = await checkState();
  } catch (e) {
    if (e instanceof ConnectError && [Code.PermissionDenied, Code.NotFound].includes(e.code)) {
      w.ended = true;
      await save();
      return;
    }
    throw e;
  }
  async function commit(change?: Change, leave?: RequestLeaveRequest) {
    if (change) {
      let added: Added | undefined;
      if (change.kind === 'add') {
        if (
          me !== r.owner ||
          r.members.length >= 10 ||
          r.members.some((v) => v.device === change.target)
        )
          throw Error('add');
        const recipientId = id(change.target);
        if (w.claim?.target !== change.target) {
          w.claim = { target: change.target, request: encode(random()) };
          await save();
        }
        const claim = decode(w.claim.request);
        const { device, keyPackage: k } = await createClient(
          DirectoryService,
          transport,
        ).claimKeyPackage({ recipientId, requestId: claim }, options());
        if (!device || !k || k.expiresUnix <= Date.now() / 1000) {
          delete w.claim;
          await save();
          throw Error('package');
        }
        added = { device, claim, data: k.data, ref: k.packageRef };
      }
      w.pending = await prepareChange(d, r, security, change, added, leave);
      delete w.conflict;
      await save();
    }
    if (!w.pending) return;
    const request = fromBinary(CommitGroupRequestSchema, decode(w.pending.request));
    try {
      await groups.commitGroup(request, options());
    } catch (e) {
      if (!(e instanceof ConnectError)) throw e;
      if (e.code === Code.FailedPrecondition || e.code === Code.InvalidArgument) {
        delete w.pending;
        delete w.claim;
        w.conflict = true;
        await save();
        throw e;
      }
      if (e.code !== Code.Aborted) throw e;
    }
    await catchUp();
    if (w.pending) throw Error('unconfirmed');
  }
  if (w.pending) {
    await commit();
    info = await status();
  }
  if (intent) {
    if (
      intent.epoch !== r.epoch ||
      intent.people !== audience(r).join() ||
      w.queue.some((q) => q.frame)
    )
      throw Error('changed');
    await commit(intent);
    info = await status();
  }
  for (const leave of info.pendingLeaves) {
    if (hex(leave.deviceId) === me) continue;
    await commit({ kind: 'remove', target: hex(leave.deviceId) }, leave);
    info = await status();
    if (w.conflict) break;
  }
  if (!info.pendingRemovals.length) {
    for (const a of receipts(w.feed, r.members.length)) enqueueRoom(d, r, a);
    while (w.queue.length) {
      const q = w.queue[0];
      if (!q) break;
      if (!q.frame) {
        if (q.audience !== audience(r).join()) break;
        await seal(d, r, q);
        await save();
      }
      if (!q.frame) throw Error('frame');
      const envelope = fromBinary(EnvelopeSchema, decode(q.frame));
      let response;
      try {
        response = await journal.sendMessage(
          {
            envelope,
            progress: { joinId, afterSeq: BigInt(r.cursor) },
            requestPush: !!activity?.push && q.action.kind === 'text',
          },
          options(),
        );
      } catch (e) {
        if (
          !(e instanceof ConnectError) ||
          e.code !== Code.Aborted ||
          !/^epoch=[0-9]+$/.test(e.rawMessage)
        )
          throw e;
        await catchUp();
        if (
          w.queue[0] !== q ||
          BigInt(r.epoch) <= envelope.epoch ||
          BigInt(r.epoch) < BigInt(e.rawMessage.slice(6))
        )
          throw e;
        delete q.frame;
        q.key = hex(random());
        if (
          q.audience !== audience(r).join() &&
          q.action.kind !== 'text' &&
          q.action.kind !== 'edit'
        )
          w.queue.shift();
        await save();
        continue;
      }
      const { ack, page } = response;
      const last = page?.entries.at(-1);
      if (
        ack &&
        page &&
        !page.hasMore &&
        last?.envelope &&
        ack.seq === last.seq &&
        ack.seq === BigInt(r.cursor) + BigInt(page.entries.length) &&
        hex(ack.groupId) === r.group &&
        hex(ack.messageId) === hex(envelope.messageId) &&
        equals(EnvelopeSchema, last.envelope, envelope) &&
        page.entries.every((e) => e.envelope?.kind === EntryKind.APPLICATION)
      ) {
        for (const entry of page.entries) await receiveRoom(d, r, security, entry, activity);
        await save();
      } else {
        await catchUp();
      }
      if (w.queue[0] === q) throw Error('unconfirmed');
    }
    if (
      !w.queue.length &&
      w.feed.posts.length - w.rotated >= 32 &&
      w.feed.posts.at(-1)?.author === me
    )
      await commit({ kind: 'rotate', target: '' });
  }
  // Only checkpoint a persisted prefix. Full refreshes also flush short tails.
  if (
    r.cursor !== r.joinSeq &&
    r.cursor !== w.confirmed &&
    (!snapshot || BigInt(r.cursor) - BigInt(w.confirmed ?? r.joinSeq) >= 12n)
  ) {
    const ack = await journal.advanceCursor({ groupId, joinId, seq: BigInt(r.cursor) }, options());
    if (ack.seq < BigInt(r.cursor)) throw Error('cursor');
    w.confirmed = r.cursor;
    await save();
  }
}
