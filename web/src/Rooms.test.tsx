import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CryptoWorker } from '@coffeechat/crypto';
import { useRooms } from './Rooms';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const status = { revision: 1, connection: 1, online: true };
  const snapshot = { rooms: [], failures: [], receiptAt: Infinity };
  const rooms = vi.fn().mockResolvedValue(snapshot);
  const api = { journalStatus: async () => status, rooms };
  const worker = { current: { api } as unknown as CryptoWorker };
  renderHook(() => useRooms({ worker, device: '', lang: 'ru', offline: false, reload: vi.fn() }));
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  return { status, snapshot, rooms, tick };
}

it('checks idle rooms every ten minutes and refreshes membership at thirty', async () => {
  const { rooms, tick } = setup();
  await tick(599999);
  expect(rooms.mock.calls).toEqual([[true, true]]);
  await tick(1200901);
  expect(rooms.mock.calls).toEqual([
    [true, true],
    [true, false],
    [true, false],
    [true, true],
  ]);
});

it('wakes on signals, receipt deadlines and reconnects even during a quiet interval', async () => {
  const { status, snapshot, rooms, tick } = setup();
  await tick(0);
  snapshot.receiptAt = Date.now() + 30900;
  status.revision++;
  await tick(900);
  expect(rooms).toHaveBeenLastCalledWith(true, false);
  snapshot.receiptAt = Infinity;
  await tick(30600);
  expect(rooms).toHaveBeenCalledTimes(3);
  status.online = false;
  await tick(900);
  status.online = true;
  status.connection++;
  await tick(900);
  expect(rooms).toHaveBeenCalledTimes(4);
  expect(rooms).toHaveBeenLastCalledWith(true, true);
});

it('retries failed full refreshes without waiting for the idle deadline', async () => {
  const { rooms, tick } = setup();
  rooms.mockRejectedValueOnce(Error('offline'));
  await tick(10800);
  expect(rooms.mock.calls).toEqual([[true, true], [false], [true, true]]);
});
