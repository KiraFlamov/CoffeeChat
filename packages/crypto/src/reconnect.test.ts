import { afterEach, expect, it, vi } from 'vitest';
import { Reconnect } from './reconnect';

afterEach(() => {
  vi.useRealTimers();
});

it('replaces expiry on close, backs off with jitter and resets on authentication', async () => {
  vi.useFakeTimers();
  const retry = new Reconnect();
  retry.connected(Date.now() + 3600000);
  const first = vi.fn();
  void retry.wait().then(first);
  retry.failed();
  await vi.advanceTimersByTimeAsync(1999);
  expect(first).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(first).toHaveBeenCalledOnce();
  for (const delay of [4000, 8000, 16000, 32000, 60000, 60000, 2000]) {
    if (delay === 2000) retry.connected(Date.now() + 3600000);
    retry.failed();
    const ready = vi.fn();
    void retry.wait().then(ready);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ready).toHaveBeenCalledOnce();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('renews before expiry and wakes on network recovery only during backoff', async () => {
  vi.useFakeTimers();
  const retry = new Reconnect();
  retry.connected(Date.now() + 30000);
  const ready = vi.fn();
  void retry.wait().then(ready);
  retry.restored();
  await vi.advanceTimersByTimeAsync(19999);
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ready).toHaveBeenCalledOnce();
  retry.failed();
  const waiting = retry.wait();
  retry.restored();
  await waiting;
  expect(vi.getTimerCount()).toBe(0);
});
