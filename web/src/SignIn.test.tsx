import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SignIn } from './SignIn';

const start = vi.hoisted(() => vi.fn());
vi.mock('@coffeechat/crypto', () => ({ startCryptoWorker: start }));
vi.mock('./Chats', () => ({ Chats: () => null }));
afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('keeps one refresh in flight and stops listening on unmount', async () => {
  const closed = deferred<undefined>();
  const renewed = deferred<{ step: string; device: string }>();
  const session = { step: 'connected', device: 'device' };
  const api = {
    initialize: vi.fn().mockResolvedValue(session),
    waitForRefresh: vi
      .fn()
      .mockReturnValueOnce(closed.promise)
      .mockReturnValue(new Promise(() => {})),
    networkRestored: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockReturnValue(renewed.promise),
  };
  start.mockReturnValue({ api, terminate: vi.fn() });
  const ui = render(<SignIn config={{ apiUrl: '', wsUrl: '', adminKey: '' }} />);
  await waitFor(() => expect(api.waitForRefresh).toHaveBeenCalledOnce());
  expect(api.refresh).not.toHaveBeenCalled();
  await act(async () => closed.resolve(undefined));
  expect(api.refresh).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event('online'));
  document.dispatchEvent(new Event('visibilitychange'));
  expect(api.networkRestored).toHaveBeenCalledOnce();
  expect(api.waitForRefresh).toHaveBeenCalledOnce();
  await act(async () => renewed.resolve(session));
  expect(api.waitForRefresh).toHaveBeenCalledTimes(2);
  ui.unmount();
  window.dispatchEvent(new Event('online'));
  expect(api.networkRestored).toHaveBeenCalledOnce();
});
