import { fromBinary } from '@bufbuild/protobuf';
import { EnvelopeSchema, JournalEntrySchema } from '@coffeechat/proto/coffeechat/v1/journal_pb';
import { Code, ConnectError } from '@connectrpc/connect';
import {
  prepareRotation,
  pairFeed,
  pairAction,
  enqueue,
  receive,
  preview,
  exchange,
  changedGroups,
  checkpoint,
} from './journal';
import { create, toJsonString } from '@bufbuild/protobuf';
import { DeviceBindingSchema } from '@coffeechat/proto/coffeechat/v1/auth_pb';
import {
  PublicKeyPackageSchema,
  PendingWelcomeSchema,
} from '@coffeechat/proto/coffeechat/v1/directory_pb';
import { it, expect, vi } from 'vitest';
import { accept, initiate, generatePackage, suite, self, restore } from './direct';
import { decode } from './protocol';
async function identity() {
  const keys = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const mls = await crypto.subtle.exportKey('jwk', keys.privateKey);
  const b = create(DeviceBindingSchema, {
    deviceId: crypto.getRandomValues(new Uint8Array(16)),
    mlsKey: decode(mls.x ?? ''),
  });
  return {
    binding: toJsonString(DeviceBindingSchema, b),
    mls,
    login: {},
    proof: '',
    statusToken: '',
    challengeUntil: 0,
  };
}
async function pair() {
  const a = await identity(),
    b = await identity(),
    c = await identity();
  const keys = await generatePackage(b, await suite());
  const p = create(PublicKeyPackageSchema, {
    packageRef: decode(keys.ref),
    data: decode(keys.data),
    expiresUnix: BigInt(keys.expires),
  });
  const { chat, welcome } = await initiate(a, self(b), p);
  const groupId = restore(chat).groupContext.groupId;
  const item = create(PendingWelcomeSchema, {
    groupId,
    packageRef: p.packageRef,
    welcome: decode(welcome),
  });
  const joined = await accept(b, self(a), item, keys);
  return { a, b, c, p, chat, item, joined, keys };
}
it('joins the same epoch and rejects substitutions and expired packages', async () => {
  const { a, b, c, p, chat, item, joined, keys } = await pair();
  const auth = restore(chat).keySchedule.epochAuthenticator;
  expect(auth.length).toBe(32);
  expect(restore(joined).keySchedule.epochAuthenticator).toEqual(auth);
  await expect(initiate(a, self(c), p)).rejects.toThrow();
  await expect(accept(b, self(c), item, keys)).rejects.toThrow();
  await expect(
    accept(b, self(a), { ...item, groupId: new Uint8Array(16) }, keys),
  ).rejects.toThrow();
  item.welcome[50] = (item.welcome[50] ?? 0) ^ 1;
  await expect(accept(b, self(a), item, keys)).rejects.toThrow();
  const clock = vi.spyOn(Date, 'now').mockReturnValue((Number(p.expiresUnix) + 10) * 1000);
  try {
    await expect(initiate(a, self(b), p)).rejects.toThrow();
  } finally {
    clock.mockRestore();
  }
});
it('authenticates text, sender, sequence and ID in both directions across reload', async () => {
  const { a, b, chat, joined } = await pair();
  await enqueue(a, chat, 'Кофе ☕');
  await enqueue(b, joined, 'Да!');
  function entry(c: typeof chat, seq: bigint) {
    const envelope = fromBinary(EnvelopeSchema, decode(c.history?.pending[0]?.frame ?? ''));
    return create(JournalEntrySchema, { seq, envelope });
  }
  const one = entry(chat, 2n),
    two = entry(joined, 3n);
  const bad = entry(chat, 2n);
  if (!bad.envelope) throw Error();
  bad.envelope.messageId = new Uint8Array(16);
  await expect(receive(b, joined, bad)).rejects.toThrow();
  await expect(receive(b, joined, two)).rejects.toThrow();
  await expect(receive(a, chat, bad)).rejects.toThrow();
  const fake = entry(chat, 2n);
  if (!fake.envelope) throw Error();
  fake.envelope.senderDevice = self(b).deviceId;
  await expect(receive(b, joined, fake)).rejects.toThrow();
  const restored = structuredClone(joined);
  for (const item of [one, two]) {
    await receive(a, chat, item);
    await receive(b, restored, item);
  }
  await expect(receive(b, restored, one)).rejects.toThrow();
  expect(preview(chat).lines.map((l) => l.text)).toEqual(['Кофе ☕', 'Да!']);
  expect(preview(restored).lines.map((l) => l.mine)).toEqual([false, true]);
  expect(preview(chat).lines.every((l) => !l.pending)).toBe(true);
  expect(JSON.stringify(preview(chat))).not.toContain('frame');
  await expect(enqueue(a, chat, 'ы'.repeat(2049))).rejects.toThrow();
});

it('preserves direct history and pending legacy text across upgrade, then applies v2 events', async () => {
  const { a, b, chat, joined } = await pair();
  async function deliver(c: typeof chat, seq: bigint) {
    const frame = c.history?.pending[0]?.frame;
    if (!frame) throw Error('missing frame');
    const entry = create(JournalEntrySchema, {
      seq,
      envelope: fromBinary(EnvelopeSchema, decode(frame)),
    });
    await receive(a, chat, entry);
    await receive(b, joined, entry);
  }
  await enqueue(a, chat, 'старый текст');
  await deliver(chat, 2n);
  await enqueue(b, joined, 'в старой очереди');
  const old = pairFeed(a, chat).posts[0];
  pairFeed(b, joined);
  if (!old || !chat.history || !joined.history) throw Error('migration');
  chat.history.v2 = joined.history.v2 = true;
  await deliver(joined, 3n);
  await pairAction(a, chat, { kind: 'edit', target: old.key, text: 'новая версия' });
  await deliver(chat, 4n);
  await pairAction(b, joined, { kind: 'reaction', target: old.key, emoji: '👍' });
  await deliver(joined, 5n);
  await pairAction(b, joined, { kind: 'text', text: 'ответ', reply: old.key });
  await deliver(joined, 6n);
  expect(preview(chat).posts?.map((p) => p.text)).toEqual([
    'новая версия',
    'в старой очереди',
    'ответ',
  ]);
  expect(Object.values(preview(joined).posts?.[0]?.reactions ?? {})).toEqual(['👍']);
  await expect(pairAction(b, joined, { kind: 'delete', target: old.key })).rejects.toThrow();
  await pairAction(a, chat, { kind: 'delete', target: old.key });
  await deliver(chat, 7n);
  expect(preview(joined).posts?.[0]).toMatchObject({ deleted: true, text: '', reactions: {} });
  expect(JSON.stringify(preview(chat))).not.toContain('новая версия');
});

const rpc = vi.hoisted(() => ({
  checkJournals: vi.fn(),
  readJournal: vi.fn(),
  sendMessage: vi.fn(),
  advanceCursor: vi.fn(),
}));

it('skips unchanged journals and never drops pending sends or unconfirmed cursors', async () => {
  const { a, chat } = await pair();
  const clean = checkpoint(chat);
  expect(clean.dirty).toBe(false);
  await enqueue(a, chat, 'Кофе');
  const pending = checkpoint(chat);
  expect(pending.dirty).toBe(true);
  const other = Array.from({ length: 14 }, (_, i) => ({
    group: (i + 1).toString(16).padStart(32, '0'),
    seq: 1n,
    dirty: false,
  }));
  rpc.checkJournals
    .mockResolvedValueOnce({ lastSeqs: [2n, ...Array<bigint>(11).fill(1n)] })
    .mockResolvedValueOnce({ lastSeqs: [1n, 1n] });
  const headers = { Authorization: 'test' };
  const groups = await changedGroups([pending, ...other], 'https://example.test', headers);
  expect([...groups]).toEqual([chat.group, other[0]?.group]);
  expect(rpc.checkJournals.mock.calls.map(([r]) => r.groupIds.length)).toEqual([12, 2]);
  const envelope = fromBinary(EnvelopeSchema, decode(chat.history?.pending[0]?.frame ?? ''));
  await receive(a, chat, create(JournalEntrySchema, { seq: 2n, envelope }));
  expect(checkpoint(chat).dirty).toBe(true);
  if (!chat.history) throw Error();
  chat.history.confirmed = '2';
  expect(checkpoint(chat).dirty).toBe(false);
});
vi.mock('@connectrpc/connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@connectrpc/connect')>()),
  createClient: () => rpc,
}));

it('reads missed pages and a lost ACK before sending only the remaining draft', async () => {
  const { a, b, chat, joined } = await pair();
  await enqueue(a, chat, 'Первое');
  await enqueue(b, joined, 'Ответ');
  await enqueue(a, chat, 'Второе');
  function entry(c: typeof chat, seq: bigint, index = 0) {
    const envelope = fromBinary(EnvelopeSchema, decode(c.history?.pending[index]?.frame ?? ''));
    return create(JournalEntrySchema, { seq, envelope });
  }
  const first = entry(chat, 2n),
    reply = entry(joined, 3n),
    last = entry(chat, 4n, 1);
  rpc.readJournal
    .mockResolvedValueOnce({ entries: [first], hasMore: true })
    .mockResolvedValueOnce({ entries: [reply] })
    .mockResolvedValueOnce({ entries: [last] });
  rpc.sendMessage.mockResolvedValue({ ack: { ...last.envelope, seq: 4n } });
  rpc.advanceCursor.mockResolvedValue({ seq: 4n });
  const saves: string[] = [];
  await exchange(a, chat, 'https://example.test', { Authorization: 'test' }, async () => {
    saves.push(chat.history?.cursor ?? '');
  });
  expect(rpc.readJournal.mock.calls.map(([r]) => r.afterSeq)).toEqual([1n, 2n, 3n]);
  expect(rpc.sendMessage).toHaveBeenCalledExactlyOnceWith(
    { envelope: last.envelope },
    expect.anything(),
  );
  expect(saves).toEqual(['2', '3', '4', '4']);
  expect(preview(chat).lines.map((l) => l.text)).toEqual(['Первое', 'Ответ', 'Второе']);
  expect(chat.history?.pending).toHaveLength(0);
});

function journalFrame(frame: string | undefined, seq: bigint) {
  if (!frame) throw Error();
  return create(JournalEntrySchema, { seq, envelope: fromBinary(EnvelopeSchema, decode(frame)) });
}

it('keeps only the winning private commit and authenticates subsequent traffic in both directions', async () => {
  const { a, b, chat, joined } = await pair();
  await Promise.all([prepareRotation(a, chat), prepareRotation(b, joined)]);
  const win = journalFrame(chat.history?.rotation?.frame, 2n);
  const lose = journalFrame(joined.history?.rotation?.frame, 3n);
  const fake = journalFrame(chat.history?.rotation?.frame, 2n);
  if (!fake.envelope) throw Error();
  fake.envelope.messageId = new Uint8Array(16);
  await expect(receive(b, joined, fake)).rejects.toThrow();
  expect(checkpoint(joined).seq).toBe(1n);
  await receive(a, chat, win);
  await receive(b, joined, win);
  expect(joined.history?.rotation).toBeUndefined();
  expect(restore(joined).groupContext.epoch).toBe(2n);
  await expect(receive(a, chat, lose)).rejects.toThrow();
  for (const [sender, c, n] of [
    [a, chat, 3n],
    [b, joined, 4n],
  ] as const) {
    await enqueue(sender, c, 'epoch ' + n);
    const msg = journalFrame(c.history?.pending[0]?.frame, n);
    await receive(a, chat, msg);
    await receive(b, joined, msg);
  }
  expect(preview(chat).lines.map((l) => l.text)).toEqual(['epoch 3', 'epoch 4']);
  expect(preview(joined).lines.map((l) => l.mine)).toEqual([false, true]);
});

it('recovers lost commit ACK after restart and replaces only explicitly rejected offline frames', async () => {
  const { a, b, chat, joined } = await pair();
  await prepareRotation(a, chat);
  const commit = journalFrame(chat.history?.rotation?.frame, 2n);
  const recovered = structuredClone(chat);
  rpc.sendMessage.mockClear();
  rpc.readJournal.mockResolvedValueOnce({ entries: [commit] });
  rpc.advanceCursor.mockResolvedValue({ seq: 2n });
  await exchange(a, recovered, 'https://example.test', { Authorization: 'test' }, async () => {});
  expect(rpc.sendMessage).not.toHaveBeenCalled();
  await enqueue(b, joined, 'offline');
  const old = joined.history?.pending[0]?.frame;
  const sync = () =>
    exchange(b, joined, 'https://example.test', { Authorization: 'test' }, async () => {});
  rpc.readJournal.mockResolvedValueOnce({ entries: [commit] });
  rpc.sendMessage.mockRejectedValueOnce(new ConnectError('timeout', Code.DeadlineExceeded));
  await expect(sync()).rejects.toThrow();
  expect(joined.history?.pending[0]?.frame).toBe(old);
  rpc.readJournal
    .mockResolvedValueOnce({ entries: [] })
    .mockResolvedValueOnce({ entries: [] })
    .mockImplementationOnce(() => ({
      entries: [journalFrame(joined.history?.pending[0]?.frame, 3n)],
    }));
  rpc.sendMessage
    .mockRejectedValueOnce(new ConnectError('epoch=2', Code.Aborted))
    .mockImplementationOnce(({ envelope }) => ({ ack: { ...envelope, seq: 3n } }));
  rpc.advanceCursor.mockResolvedValue({ seq: 3n });
  await sync();
  const next = rpc.sendMessage.mock.calls.at(-1)?.[0].envelope;
  expect(next.epoch).toBe(2n);
  expect(next.messageId).not.toEqual(journalFrame(old, 3n).envelope?.messageId);
  await receive(a, recovered, create(JournalEntrySchema, { seq: 3n, envelope: next }));
  expect(preview(recovered).lines.map((l) => l.text)).toEqual(['offline']);
});
