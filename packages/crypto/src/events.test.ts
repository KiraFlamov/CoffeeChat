import { it, expect, vi } from 'vitest';
import {
  project,
  authorize,
  serialize,
  parse,
  markVisible,
  markLocalRead,
  receipts,
  receiptDeadline,
  boundary,
  type Feed,
  type Action,
} from './events';
const a = 'a'.repeat(32),
  b = 'b'.repeat(32),
  key = '1'.repeat(32),
  other = '2'.repeat(32);
const people = [a + ':1', b + ':1'];
function model() {
  const feed: Feed = { posts: [], floor: '0' };
  const add = (event: Action, seq: number, actor = a) =>
    project(
      feed,
      parse(serialize(event)),
      seq === 1 ? key : other,
      BigInt(seq),
      actor,
      a,
      people,
      b,
    );
  add({ kind: 'text', text: 'coffee' }, 1);
  return { feed, add };
}
it('показывает время отправителя, а локальное чтение не формирует квитанцию', () => {
  const { feed, add } = model();
  expect(feed.posts[0]?.composedAt).toBeUndefined();
  add({ kind: 'text', text: 'second', composedAt: 1700000000000 }, 2);
  expect(feed.posts[1]).toMatchObject({ composedAt: 1700000000000, unread: true });
  expect(markLocalRead(feed, [other])).toBe(true);
  expect(markLocalRead(feed, [other])).toBe(false);
  expect(feed.posts[0]?.unread).toBe(true);
  expect(feed.seen).toBeUndefined();
});
it.each([
  [2, 5000],
  [4, 5000],
  [5, 30000],
  [10, 30000],
])('сохраняет срок первой квитанции для %i участников', (size, delay) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const { feed, add } = model();
    expect(receiptDeadline(feed)).toBe(6000);
    clock.mockReturnValue(1000 + delay - 1);
    add({ kind: 'text', text: 'second' }, 2);
    markVisible(feed, [key, other], b);
    expect(receipts(feed, size)).toEqual([]);
    expect(receiptDeadline(feed, size)).toBe(1000 + delay);
    clock.mockReturnValue(1000 + delay);
    expect(receipts(feed, size)).toEqual([{ kind: 'receipt', through: '2', from: '1', to: '2' }]);
    expect(receiptDeadline(feed, size)).toBe(Infinity);
    expect(receipts(feed, size)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
it('отправляет квитанцию сразу на двадцатом событии и сбрасывает срок при смене состава', () => {
  const { feed, add } = model();
  for (let n = 2; n <= 19; n++) add({ kind: 'reaction', target: key, emoji: '👍' }, n);
  expect(receipts(feed, 10)).toEqual([]);
  add({ kind: 'text', text: 'last' }, 20);
  expect(receipts(feed, 10)).toEqual([{ kind: 'receipt', through: '20' }]);
  add({ kind: 'text', text: 'new' }, 21);
  expect(receiptDeadline(feed, 10)).toBeLessThan(Infinity);
  boundary(feed, '22');
  expect(receiptDeadline(feed, 4)).toBe(Infinity);
});
it('проверяет UTF-8 и полномочия, удаление терминально', () => {
  const { feed, add } = model();
  expect(() => serialize({ kind: 'text', text: '☕'.repeat(1366) })).toThrow();
  expect(() => serialize({ kind: 'text', text: '🙂'.repeat(1024) })).not.toThrow();
  add({ kind: 'edit', target: key, text: 'spoof' }, 2, b);
  add({ kind: 'title', title: 'spoof' }, 3, b);
  expect(feed.title).toBeUndefined();
  expect(feed.posts[0]?.text).toBe('coffee');
  const edit = { kind: 'edit' as const, target: key, text: 'tea' };
  const next = [a + ':1', b + ':2'];
  expect(() => authorize(feed, edit, a, a, next)).toThrow();
  authorize(feed, edit, a, a, next, next.join());
  add(edit, 4);
  add({ kind: 'reaction', target: key, emoji: '👍' }, 5, b);
  add({ kind: 'text', reply: key, text: 'yes' }, 6, b);
  expect(feed.posts[0]?.reactions[b]).toBe('👍');
  add({ kind: 'delete', target: key }, 7);
  add(edit, 8);
  expect(feed.posts[0]).toMatchObject({ text: '', deleted: true, reactions: {} });
  expect(feed.posts[1]?.reply).toBe(key);
  expect(JSON.stringify(feed)).not.toContain('tea');
});
it('объединяет видимые сообщения через служебные записи, сохраняя пропуски', () => {
  const { feed, add } = model();
  add({ kind: 'receipt', through: '1' }, 2, b);
  add({ kind: 'text', text: 'second' }, 3);
  const third = '3'.repeat(32);
  project(feed, { kind: 'text', text: 'hidden' }, third, 4n, a, a, people, b);
  const fourth = '4'.repeat(32);
  project(feed, { kind: 'text', text: 'last' }, fourth, 5n, a, a, people, b);
  markVisible(feed, [key], b);
  markVisible(feed, [other, fourth], b);
  expect(feed.ranges).toEqual([
    { from: '1', to: '3' },
    { from: '5', to: '5' },
  ]);
});
it('не раскрывает пропуски чтения, не отвечает на квитанции и разделяет интервалы', () => {
  const { feed, add } = model();
  add({ kind: 'text', text: 'second' }, 2);
  feed.hiddenThrough = '1';
  markVisible(feed, [key, other], b);
  expect(receipts(feed)).toEqual([]);
  feed.since = Date.now() - 5100;
  expect(receipts(feed)).toEqual([{ kind: 'receipt', through: '2', from: '2', to: '2' }]);
  add({ kind: 'receipt', through: '7', from: '1', to: '7' }, 3, b);
  expect(feed.posts[0]?.read).toEqual([]);
  add({ kind: 'receipt', through: '2', from: '2', to: '2' }, 4, b);
  expect(feed.posts.map((p) => p.read)).toEqual([[], [b]]);
  expect(feed.posts.map((p) => p.delivered)).toEqual([[b], [b]]);
  expect(feed.since).toBeUndefined();
  boundary(feed, '5');
  add({ kind: 'receipt', through: '2', from: '1', to: '2' }, 6, b);
  expect(feed.posts[0]?.read).toEqual([]);
});

it('хранит аватар по порядку журнала независимо от имени и версии клиента', () => {
  const { feed, add } = model();
  add({ kind: 'text', text: 'hello', avatarId: 5 }, 4);
  add({ kind: 'text', text: 'old', avatarId: 2 }, 3);
  add({ kind: 'text', text: 'legacy', displayName: 'Coffee' }, 5);
  expect(feed.avatars?.[a]?.id).toBe(5);
  add({ kind: 'text', text: 'reset', avatarId: 0 }, 6);
  expect(feed.avatars?.[a]?.id).toBe(0);
  expect(feed.names?.[a]?.name).toBe('Coffee');
});
it('имя меняется только с более новым текстом, неизвестное поле и сброс различаются', () => {
  const { feed, add } = model();
  add({ kind: 'text', text: 'one', displayName: '  Cafe\u0301  ' }, 4);
  add({ kind: 'text', text: 'old', displayName: 'Old' }, 2);
  add({ kind: 'text', text: 'old client' }, 5);
  expect(feed.names?.[a]).toEqual({ seq: '4', name: 'Café' });
  add({ kind: 'text', text: 'reset', displayName: '' }, 6);
  expect(feed.names?.[a]?.name).toBe('');
});
it.each(['a\n', '\u202etest', '\ud800', '☕'.repeat(33)])(
  'ошибка имени не скрывает текст',
  (displayName) => {
    const { feed, add } = model();
    add({ kind: 'text', text: 'ok', displayName }, 2);
    expect(feed.names).toBeUndefined();
    expect(feed.posts.at(-1)?.text).toBe('ok');
  },
);

it('сохраняет ответ на 4096 байт с именем на 128 байт и отклоняет лишний байт текста', () => {
  const reply = {
    kind: 'text' as const,
    text: 'Я'.repeat(2048),
    reply: key,
    displayName: '🌱'.repeat(32),
    avatarId: 8,
    composedAt: 1700000000000,
  };
  expect(parse(serialize(reply))).toEqual(reply);
  expect(() => serialize({ ...reply, text: reply.text + 'x' })).toThrow('text');
});
