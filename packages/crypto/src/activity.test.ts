import { it, expect, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { createRouterTransport } from '@connectrpc/connect';
import type { Identity } from './vault';
import {
  ActivityService,
  OnlineSnapshotSchema,
  TypingHintSchema,
} from '@coffeechat/proto/coffeechat/v1/activity_pb';
import { Activity } from './activity';
import { id } from './protocol';

it('сохраняет настройки при замене сокета и отправляет отложенное ограничение', async () => {
  const activity = new Activity();
  const reads = vi.fn(() => ({ revision: 1n, showTyping: true, typingAvailable: true }));
  const writes = vi.fn(() => ({ revision: 2n }));
  const transport = createRouterTransport((router) => {
    router.service(ActivityService, { readSettings: reads, updateSettings: writes });
  });
  const identity = {} as Identity;
  const args = [
    identity,
    async () => {},
    transport,
    () => ({ headers: { Authorization: 'test' } }),
  ] as const;
  await activity.settings(...args, true);
  await activity.settings(...args, true);
  expect(reads).toHaveBeenCalledTimes(1);
  await activity.settings(...args, false, { typing: false });
  expect(activity.typing).toBe(false);
  expect(writes).not.toHaveBeenCalled();
  expect((await activity.settings(...args, true)).pending).toBe(false);
  expect(writes).toHaveBeenCalledWith(
    expect.objectContaining({ showTyping: false }),
    expect.anything(),
  );
  activity.invalidate();
  await activity.settings(...args, true);
  expect(reads).toHaveBeenCalledTimes(3);
});

it('отбрасывает чужие и устаревшие статусы, снимает их при смене чата', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
  try {
    const a = new Activity();
    const group = '1'.repeat(32),
      peer = '2'.repeat(32);
    a.select(group, '7');
    expect(a.query([group])).toBeUndefined();
    a.online = true;
    expect(a.query([peer])).toBeUndefined();
    expect(a.query([group])).toEqual(id(group));
    expect(a.query([group])).toBeUndefined();
    const hint = create(TypingHintSchema, {
      groupId: id(group),
      epoch: 6n,
      senderDevice: id(peer),
      expiresUnixMs: 999999999n,
    });
    a.hint(hint);
    expect(a.status().typing).toEqual([]);
    hint.epoch = 7n;
    a.hint(hint);
    a.snapshot(
      create(OnlineSnapshotSchema, { epoch: 7n, groupId: id(group), deviceIds: [id(peer)] }),
    );
    expect(a.status().typing).toEqual([peer]);
    a.received(peer, 7n, peer);
    a.received(group, 6n, peer);
    expect(a.status().typing).toEqual([peer]);
    a.received(group, 7n, peer);
    expect(a.status().typing).toEqual([]);
    a.hint(hint);
    clock.mockReturnValue(16000);
    expect(a.status().typing).toEqual([]);
    expect(a.status().online).toEqual([peer]);
    clock.mockReturnValue(200000);
    expect(a.status().online).toEqual([]);
    expect(a.query([group])).toEqual(id(group));
    a.hint(hint);
    a.select(peer, '7');
    expect(a.status().typing).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
it('при отключённом Push сохраняет возможность отписки и не требует закрывать сокет', async () => {
  const activity = new Activity();
  const identity = {} as Identity;
  const subscriptionId = id('1'.repeat(32));
  let key = new Uint8Array(65);
  const transport = createRouterTransport((router) => {
    router.service(ActivityService, {
      readSettings: () => ({ revision: 1n, subscriptionId, applicationServerKey: key }),
    });
  });
  const load = () =>
    activity.settings(
      identity,
      async () => {},
      transport,
      () => ({ headers: { Authorization: 'test' } }),
      true,
    );
  await load();
  expect(activity.backgroundPush).toBe(true);
  key = new Uint8Array();
  activity.invalidate();
  expect((await load()).subscription).toBe('1'.repeat(32));
  expect(activity.backgroundPush).toBe(false);
});
