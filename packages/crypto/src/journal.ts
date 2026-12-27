import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  JournalService,
  EntryKind,
  EnvelopeSchema,
  type JournalEntry,
} from '@coffeechat/proto/coffeechat/v1/journal_pb';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { messaging, restore, self, type Chat } from './direct';
import { id, encode, decode, hex, digest } from './protocol';
import type { Identity } from './vault';

import {
  aad,
  authorize,
  serialize,
  parse,
  project,
  receipts,
  type Action,
  type Feed,
} from './events';
interface Line {
  action?: Action;
  key: string;
  text: string;
  mine: boolean;
}
export interface History {
  v2?: boolean;
  feed?: Feed;
  cursor: string;
  confirmed?: string;
  rotation?: { frame: string; next: string };
  lastRotation?: number;
  lines: Line[];
  pending: (Line & { frame: string })[];
}

function history(chat: Chat): History {
  return (chat.history ??= { cursor: '1', lines: [], pending: [] });
}

export function pairFeed(d: Identity, chat: Chat) {
  const h = history(chat),
    me = hex(self(d).deviceId);
  if (!h.feed) {
    const feed: Feed = { posts: [], floor: h.cursor };
    for (const l of h.lines) {
      project(
        feed,
        { kind: 'text', text: l.text },
        l.key,
        0n,
        l.mine ? me : chat.peer,
        '',
        [me + ':', chat.peer + ':'],
        me,
      );
    }
    delete feed.since;
    delete feed.through;
    feed.count = 0;
    h.feed = feed;
  }
  return h.feed;
}
export async function pairAction(d: Identity, chat: Chat, a: Action) {
  const h = history(chat),
    me = hex(self(d).deviceId);
  if (!h.v2 || a.kind === 'title') throw Error('version');
  authorize(pairFeed(d, chat), a, me, '', [me + ':', chat.peer + ':']);
  const item = await sealLine(d, chat, a.kind === 'text' ? a.text : '', a);
  h.pending.push(item);
  return item.key;
}
export function preview(chat: Chat) {
  const h = history(chat);
  return {
    group: chat.group,
    peer: chat.peer,
    events: h.v2,
    epoch: h.v2 ? String(restore(chat).groupContext.epoch) : '',
    avatars: h.feed?.avatars ?? {},
    names: h.feed?.names ?? {},
    receiptsPending: !!h.feed?.since && !!h.v2,
    posts: h.feed?.posts,
    drafts: h.pending
      .filter((l) => l.action?.kind !== 'receipt')
      .map((l) => ({
        key: l.key,
        action: l.action ?? { kind: 'text' as const, text: l.text },
        changed: false,
      })),
    lines: [
      ...h.lines.map((l) => ({ ...l, pending: false })),
      ...h.pending.map(({ key, text, mine }) => ({ key, text, mine, pending: true })),
    ],
  };
}

export async function prepareRotation(d: Identity, chat: Chat) {
  const h = history(chat);
  if (h.rotation || h.pending.length) throw Error('busy');
  const messageId = crypto.getRandomValues(new Uint8Array(16));
  const session = await messaging(d, chat);
  const { data, next } = await session.rotate(messageId);
  const envelope = create(EnvelopeSchema, {
    groupId: id(chat.group),
    senderDevice: self(d).deviceId,
    messageId,
    epoch: session.epoch,
    kind: EntryKind.COMMIT,
    mlsMessage: data,
  });
  h.rotation = { frame: encode(toBinary(EnvelopeSchema, envelope)), next };
}

export async function enqueue(d: Identity, chat: Chat, text: string) {
  if (history(chat).v2)
    return pairAction(d, chat, {
      kind: 'text',
      text,
      composedAt: Date.now(),
      displayName: d.displayName,
      avatarId: d.avatarId,
    });
  history(chat).pending.push(await sealLine(d, chat, text));
}

async function sealLine(d: Identity, chat: Chat, text: string, action?: Action) {
  const bytes = action ? serialize(action) : new TextEncoder().encode(text);
  if (!action && (!text.trim() || bytes.length > 4096)) throw Error('invalid');
  const messageId = crypto.getRandomValues(new Uint8Array(16));
  const session = await messaging(d, chat);
  const mlsMessage = await session.seal(bytes, action ? aad(messageId) : messageId);
  const envelope = create(EnvelopeSchema, {
    groupId: id(chat.group),
    senderDevice: self(d).deviceId,
    messageId,
    epoch: session.epoch,
    kind: EntryKind.APPLICATION,
    mlsMessage,
  });
  return {
    ...(action ? { action } : {}),
    key: hex(messageId),
    text,
    mine: true,
    frame: encode(toBinary(EnvelopeSchema, envelope)),
  };
}

export async function receive(
  d: Identity,
  chat: Chat,
  entry: JournalEntry,
  activity?: import('./activity').Activity,
) {
  const h = history(chat);
  const e = entry.envelope;
  if (
    entry.seq !== BigInt(h.cursor) + 1n ||
    !e ||
    hex(e.groupId) !== chat.group ||
    e.messageId.length !== 16 ||
    (e.kind !== EntryKind.APPLICATION && e.kind !== EntryKind.COMMIT) ||
    e.epoch !== restore(chat).groupContext.epoch
  )
    throw Error('invalid');
  const key = hex(e.messageId);
  if (h.lines.some((l) => l.key === key)) throw Error('invalid');
  const me = hex(self(d).deviceId);
  const own = hex(e.senderDevice) === me;
  const entryEpoch = e.epoch;
  function apply(action: Action | undefined) {
    const feed = pairFeed(d, chat);
    project(
      feed,
      action,
      key,
      entry.seq,
      own ? me : chat.peer,
      '',
      [me + ':', chat.peer + ':'],
      me,
    );
    if (!own && action?.kind === 'text') activity?.received(chat.group, entryEpoch, chat.peer);
    h.lines = feed.posts.map((p) => ({ key: p.key, text: p.text, mine: p.author === me }));
  }
  if (e.kind === EntryKind.COMMIT) {
    if (own) {
      if (!h.rotation || h.rotation.frame !== encode(toBinary(EnvelopeSchema, e)))
        throw Error('invalid');
      chat.state = h.rotation.next;
    } else {
      if (hex(e.senderDevice) !== chat.peer) throw Error('invalid');
      await (await messaging(d, chat)).applyRotation(e.mlsMessage, e.messageId);
    }
    delete h.rotation;
    h.lastRotation = h.lines.length;
  } else if (own) {
    if (h.feed?.cancelled?.length) {
      const n = h.feed.cancelled.indexOf(encode(await digest(toBinary(EnvelopeSchema, e))));
      if (n >= 0) {
        h.feed.cancelled.splice(n, 1);
        h.cursor = String(entry.seq);
        return;
      }
    }
    const first = h.pending[0];
    if (!first || first.frame !== encode(toBinary(EnvelopeSchema, e))) throw Error('invalid');
    if (first.action || h.feed) apply(first.action ?? { kind: 'text', text: first.text });
    else h.lines.push({ key, text: first.text, mine: true });
    h.pending.shift();
  } else {
    if (hex(e.senderDevice) !== chat.peer) throw Error('invalid');
    const { bytes, version } = await (
      await messaging(d, chat)
    ).open(e.mlsMessage, e.messageId, aad(e.messageId));
    if (version === 2) apply(parse(bytes));
    else {
      if (bytes.length > 4096) throw Error('invalid');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!text.trim()) throw Error('invalid');
      if (h.feed) apply({ kind: 'text', text });
      else h.lines.push({ key, text, mine: false });
    }
  }
  h.cursor = entry.seq.toString();
}

function journalClient(apiUrl: string) {
  return createClient(
    JournalService,
    createConnectTransport({ baseUrl: apiUrl, useBinaryFormat: true, defaultTimeoutMs: 8000 }),
  );
}

export function checkpoint(chat: Chat) {
  const h = history(chat);
  return {
    group: chat.group,
    seq: BigInt(h.cursor),
    dirty:
      !!h.feed?.since ||
      !!h.rotation ||
      h.pending.length > 0 ||
      (h.cursor !== '1' && h.confirmed !== h.cursor),
  };
}

// Сверка не меняет курсор. Перед чтением заново открываем состояние под Web Lock.
export async function changedGroups(
  points: ReturnType<typeof checkpoint>[],
  apiUrl: string,
  headers: { Authorization: string },
  activity?: import('./activity').Activity,
) {
  const work = new Set(points.filter((p) => p.dirty).map((p) => p.group));
  const clean = points.filter((p) => !p.dirty);
  const rpc = journalClient(apiUrl);
  for (let i = 0; i < clean.length; i += 12) {
    const batch = clean.slice(i, i + 12);
    const onlineGroupId = activity?.query(batch.map((v) => v.group));
    if (!onlineGroupId && batch.length === 1 && batch[0]) {
      work.add(batch[0].group);
      continue;
    }
    try {
      const { lastSeqs, online } = await rpc.checkJournals(
        { ...(onlineGroupId ? { onlineGroupId } : {}), groupIds: batch.map((p) => id(p.group)) },
        { headers },
      );
      activity?.snapshot(online);
      if (lastSeqs.length !== batch.length) throw Error('invalid');
      batch.forEach((p, index) => {
        if (lastSeqs[index] !== p.seq) work.add(p.group);
      });
    } catch (error) {
      // При обновлении сервера или недоступном чате читаем эту пачку по одному.
      if (
        !(error instanceof ConnectError) ||
        ![Code.Unimplemented, Code.PermissionDenied, Code.Unauthenticated].includes(error.code)
      )
        throw error;
      for (const p of batch) work.add(p.group);
    }
  }
  return work;
}

export async function exchange(
  d: Identity,
  chat: Chat,
  apiUrl: string,
  headers: { Authorization: string },
  save: () => Promise<void>,
  activity?: import('./activity').Activity,
) {
  const rpc = journalClient(apiUrl);
  const h = history(chat),
    groupId = id(chat.group);
  async function catchUp() {
    for (;;) {
      const page = await rpc.readJournal({ groupId, afterSeq: BigInt(h.cursor) }, { headers });
      if (!page.entries.length && page.hasMore) throw Error('invalid');
      for (const entry of page.entries) await receive(d, chat, entry, activity);
      if (page.entries.length) await save();
      if (!page.hasMore) break;
    }
  }
  // После разрыва в журнале уже могут быть сообщения с потерянным ACK.
  await catchUp();
  // Снимаем запись с очереди только при чтении того же конверта из журнала.
  // До этого повторы отправляют уже сохранённые байты, не двигая MLS повторно.
  async function send(frame: string, requestPush = false) {
    const envelope = fromBinary(EnvelopeSchema, decode(frame));
    try {
      const { ack } = await rpc.sendMessage(
        requestPush ? { envelope, requestPush } : { envelope },
        { headers },
      );
      if (
        !ack ||
        hex(ack.groupId) !== chat.group ||
        hex(ack.messageId) !== hex(envelope.messageId) ||
        ack.seq <= BigInt(h.cursor)
      )
        throw Error('invalid');
      return true;
    } catch (error) {
      if (
        !(error instanceof ConnectError) ||
        error.code !== Code.Aborted ||
        !/^epoch=[0-9]+$/.test(error.rawMessage)
      )
        throw error;
      const current = BigInt(error.rawMessage.slice(6));
      if (current <= envelope.epoch) throw error;
      await catchUp();
      if (restore(chat).groupContext.epoch < current) throw error;
      return false;
    }
  }

  async function finishRotation() {
    if (!h.rotation) return;
    if (await send(h.rotation.frame)) await catchUp();
    if (h.rotation) throw Error('invalid');
  }

  await finishRotation();
  if (h.v2 && h.feed?.since) {
    const batch = receipts(h.feed);
    for (const a of batch) await pairAction(d, chat, a);
    if (batch.length) await save();
  }
  for (const item of [...h.pending]) {
    const alert = !!activity?.push && (!item.action || item.action.kind === 'text');
    if (await send(item.frame, alert)) continue;
    // Only an explicit epoch rejection plus an authenticated journal transition
    // permits replacing a frame. A timeout must leave its ID and bytes intact.
    if (h.pending[0] !== item) throw Error('invalid');
    const replacement = await sealLine(d, chat, item.text, item.action);
    h.pending[0] = replacement;
    await save();
    if (!(await send(replacement.frame, alert))) throw Error('retry');
  }
  if (h.pending.length) await catchUp();
  // Rotate after a batch, never in the middle of unconfirmed application frames.
  if (!h.pending.length && h.lines.at(-1)?.mine && h.lines.length - (h.lastRotation ?? 0) >= 32) {
    await prepareRotation(d, chat);
    await save();
    await finishRotation();
  }
  if (h.cursor !== '1' && h.confirmed !== h.cursor) {
    const seq = BigInt(h.cursor);
    const ack = await rpc.advanceCursor({ groupId, seq }, { headers });
    if (ack.seq < seq) throw Error('invalid');
    h.confirmed = h.cursor;
    await save();
  }
}
