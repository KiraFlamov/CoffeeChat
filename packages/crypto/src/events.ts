import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ChatEventSchema } from '@coffeechat/proto/coffeechat/v1/group_pb';
import { hex, id } from './protocol';

export function displayName(raw: string) {
  const name = raw.normalize('NFC').trim();
  if (
    /[\p{Cc}\p{Bidi_Control}\p{Cs}]/u.test(raw) ||
    Array.from(name).length > 32 ||
    new TextEncoder().encode(name).length > 128
  )
    return undefined;
  return name;
}
export type Action =
  | {
      kind: 'text';
      text: string;
      composedAt?: number | undefined;
      displayName?: string | undefined;
      avatarId?: number | undefined;
      reply?: string | undefined;
    }
  | { kind: 'edit'; target: string; text: string }
  | { kind: 'delete'; target: string }
  | { kind: 'reaction'; target: string; emoji: string }
  | { kind: 'title'; title: string }
  | { kind: 'receipt'; through: string; from?: string | undefined; to?: string | undefined };
export interface Post {
  unread?: boolean;
  composedAt?: number | undefined;
  key: string;
  seq: string;
  author: string;
  audience: string[];
  text: string;
  reply?: string | undefined;
  deleted?: boolean;
  edited?: boolean;
  missing?: boolean;
  reactions: Record<string, string>;
  delivered: string[];
  read: string[];
}
export interface Feed {
  avatars?: Record<string, { seq: string; id: number }>;
  names?: Record<string, { seq: string; name: string }>;
  hiddenThrough?: string;
  cancelled?: string[];
  posts: Post[];
  title?: string;
  floor: string;
  through?: string;
  since?: number;
  count?: number;
  seen?: string[];
  ranges?: { from: string; to: string }[];
}
export const emojis = ['👍', '❤️', '😂', '😮', '😢', '👎'];
export const aad = (messageId: Uint8Array) => new Uint8Array([2, ...messageId]);
export function serialize(a: Action) {
  const pack = (body: Parameters<typeof build>[0]) => toBinary(ChatEventSchema, build(body));
  function build(
    body: import('@bufbuild/protobuf').MessageInitShape<typeof ChatEventSchema>['body'],
  ) {
    if (!body) throw Error();
    return create(ChatEventSchema, { body });
  }
  switch (a.kind) {
    case 'text':
    case 'edit': {
      if (!a.text.trim() || new TextEncoder().encode(a.text).length > 4096) throw Error('text');
      return a.kind === 'text'
        ? pack({
            case: 'text',
            value: {
              text: a.text,
              composedUnixMs: a.composedAt === undefined ? undefined : BigInt(a.composedAt),
              displayName: a.displayName === undefined ? undefined : displayName(a.displayName),
              avatarId: a.avatarId,
              replyTo: a.reply ? id(a.reply) : new Uint8Array(),
            },
          })
        : pack({ case: 'edit', value: { text: a.text, target: id(a.target) } });
    }
    case 'reaction':
      if (a.emoji && !emojis.includes(a.emoji)) throw Error('emoji');
      return pack({ case: 'reaction', value: { target: id(a.target), emoji: a.emoji } });
    case 'delete':
      return pack({ case: 'delete', value: { target: id(a.target) } });
    case 'title':
      if (
        !a.title.trim() ||
        new TextEncoder().encode(a.title).length > 128 ||
        /\p{Cc}/u.test(a.title)
      )
        throw Error('title');
      return pack({ case: 'title', value: { title: a.title } });
    case 'receipt':
      return pack({
        case: 'receipt',
        value: {
          deliveredThrough: BigInt(a.through),
          readFrom: a.from ? BigInt(a.from) : undefined,
          readThrough: a.to ? BigInt(a.to) : undefined,
        },
      });
  }
}
export function parse(bytes: Uint8Array): Action | undefined {
  try {
    const b = fromBinary(ChatEventSchema, bytes).body;
    switch (b.case) {
      case 'text':
        return {
          kind: 'text',
          text: b.value.text,
          composedAt:
            b.value.composedUnixMs &&
            b.value.composedUnixMs > 0n &&
            b.value.composedUnixMs < 253402300800000n
              ? Number(b.value.composedUnixMs)
              : undefined,
          displayName:
            b.value.displayName === undefined ? undefined : displayName(b.value.displayName),
          avatarId: b.value.avatarId,
          reply: b.value.replyTo.length ? hex(b.value.replyTo) : undefined,
        };
      case 'edit':
        return { kind: 'edit', text: b.value.text, target: hex(b.value.target) };
      case 'delete':
        return { kind: 'delete', target: hex(b.value.target) };
      case 'reaction':
        return { kind: 'reaction', target: hex(b.value.target), emoji: b.value.emoji };
      case 'title':
        return { kind: 'title', title: b.value.title };
      case 'receipt':
        return {
          kind: 'receipt',
          through: String(b.value.deliveredThrough),
          from: b.value.readFrom?.toString(),
          to: b.value.readThrough?.toString(),
        };
    }
  } catch {
    return;
  }
}
export function authorize(
  feed: Feed,
  a: Action,
  me: string,
  owner: string,
  audience: string[],
  confirmed?: string,
) {
  serialize(a);
  if (a.kind === 'title' && owner !== me) throw Error('owner');
  const target = 'target' in a ? a.target : a.kind === 'text' ? a.reply : undefined;
  if (!target) return;
  const p = feed.posts.find((p) => p.key === target);
  if (
    !p ||
    p.deleted ||
    p.missing ||
    (a.kind !== 'reaction' && a.kind !== 'text' && p.author !== me)
  )
    throw Error('target');
  if (
    a.kind === 'edit' &&
    audience.some((v) => !p.audience.includes(v)) &&
    confirmed !== audience.join()
  )
    throw Error('audience');
}
export function project(
  feed: Feed,
  a: Action | undefined,
  key: string,
  seq: bigint,
  author: string,
  owner: string,
  audience: string[],
  me: string,
) {
  if (!a) return;
  try {
    serialize(a);
  } catch {
    return;
  }
  if (a.kind === 'receipt') {
    const through = BigInt(a.through),
      floor = BigInt(feed.floor);
    if (
      through <= floor ||
      through >= seq ||
      !!a.from !== !!a.to ||
      (a.from &&
        a.to &&
        (BigInt(a.from) <= floor || BigInt(a.from) > BigInt(a.to) || BigInt(a.to) > through))
    )
      return;
    const member = audience.find((v) => v.startsWith(author + ':'));
    for (const p of feed.posts) {
      if (
        !member ||
        p.author === author ||
        !p.audience.includes(member) ||
        BigInt(p.seq) <= floor ||
        BigInt(p.seq) > through
      )
        continue;
      if (!p.delivered.includes(author)) p.delivered.push(author);
      if (
        a.from &&
        a.to &&
        BigInt(p.seq) >= BigInt(a.from) &&
        BigInt(p.seq) <= BigInt(a.to) &&
        !p.read.includes(author)
      )
        p.read.push(author);
    }
    return;
  }
  if (author !== me) {
    feed.through = String(seq);
    feed.since ??= Date.now();
    feed.count = (feed.count ?? 0) + 1;
  }
  if (a.kind === 'title') {
    if (author === owner) feed.title = a.title;
    return;
  }
  const base = { key, seq: String(seq), author, audience, reactions: {}, delivered: [], read: [] };
  if (a.kind === 'text') {
    const name = a.displayName === undefined ? undefined : displayName(a.displayName);
    const avatar = feed.avatars?.[author];
    if (a.avatarId !== undefined && (!avatar || BigInt(avatar.seq) < seq)) {
      (feed.avatars ??= {})[author] = { seq: String(seq), id: a.avatarId };
    }
    const previous = feed.names?.[author];
    if (name !== undefined && (!previous || BigInt(previous.seq) < seq)) {
      (feed.names ??= {})[author] = { seq: String(seq), name };
    }
    const reply =
      a.reply && feed.posts.some((p) => p.key === a.reply)
        ? a.reply
        : a.reply
          ? 'missing'
          : undefined;
    feed.posts.push({
      ...base,
      text: a.text,
      reply,
      composedAt: a.composedAt,
      unread: author !== me,
    });
    return;
  }
  const p = feed.posts.find((p) => p.key === a.target);
  if (!p) {
    if (a.kind === 'edit') feed.posts.push({ ...base, text: '', missing: true });
    return;
  }
  if (p.deleted || p.missing) return;
  if (a.kind === 'reaction') {
    if (a.emoji) p.reactions[author] = a.emoji;
    else Reflect.deleteProperty(p.reactions, author);
  } else if (author === p.author) {
    if (a.kind === 'edit') {
      p.text = a.text;
      p.edited = true;
    } else {
      p.deleted = true;
      p.text = '';
      p.reactions = {};
      delete p.reply;
      delete p.edited;
    }
  }
}
export function markLocalRead(feed: Feed, keys: string[]) {
  const visible = new Set(keys);
  let changed = false;
  for (const p of feed.posts)
    if (p.unread && visible.has(p.key)) {
      delete p.unread;
      changed = true;
    }
  return changed;
}
export function markVisible(feed: Feed, keys: string[], me: string) {
  const seen = (feed.seen ??= []);
  let previous: string | undefined;
  for (const p of feed.posts) {
    // Journal entries between consecutive posts can be commits or receipts.
    // Never bridge even one intervening post without its own visibility check.
    const adjacent = previous;
    previous = p.seq;
    if (
      !keys.includes(p.key) ||
      seen.includes(p.key) ||
      p.author === me ||
      BigInt(p.seq) <= BigInt(feed.hiddenThrough ?? '0') ||
      BigInt(p.seq) <= BigInt(feed.floor) ||
      p.missing ||
      p.deleted
    )
      continue;
    seen.push(p.key);
    const ranges = (feed.ranges ??= []);
    const last = ranges.at(-1);
    if (last && last.to === adjacent && BigInt(last.to) < BigInt(p.seq)) last.to = p.seq;
    else ranges.push({ from: p.seq, to: p.seq });
    feed.since ??= Date.now();
  }
}
// Keep the first event's deadline even if new signals arrive during the window.
export function receiptDeadline(feed: Feed, members = 2) {
  if (feed.since === undefined || !feed.through) return Infinity;
  if ((feed.count ?? 0) >= 20) return feed.since;
  return feed.since + (members >= 5 ? 30000 : 5000);
}
export function receipts(feed: Feed, members = 2): Action[] {
  if (!feed.through || Date.now() < receiptDeadline(feed, members)) return [];
  const through = feed.through;
  delete feed.since;
  feed.count = 0;
  const ranges = feed.ranges?.splice(0) ?? [];
  return ranges.length
    ? ranges.map((r) => ({ kind: 'receipt', through, ...r }))
    : [{ kind: 'receipt', through }];
}
export function boundary(feed: Feed, seq: string) {
  feed.floor = seq;
  delete feed.through;
  delete feed.ranges;
  delete feed.since;
  delete feed.seen;
  feed.count = 0;
}
