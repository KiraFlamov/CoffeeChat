import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SignIn } from './SignIn';

const start = vi.hoisted(() => vi.fn());
vi.mock('@coffeechat/crypto', () => ({ startCryptoWorker: start }));
vi.mock('./Chats', () => ({ Chats: () => null }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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
it('открывает экран PIN и меняет язык, когда localStorage недоступен', async () => {
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  });
  const api = { initialize: vi.fn().mockResolvedValue({ step: 'locked', retryAt: 0 }) };
  start.mockReturnValue({ api, terminate: vi.fn() });
  const ui = render(<SignIn config={{ apiUrl: '', wsUrl: '', adminKey: '' }} />);
  await ui.findByText('С возвращением');
  fireEvent.click(ui.getByText('EN'));
  expect(ui.getByText('Welcome back')).toBeDefined();
  expect(ui.getByText('Could not save your language preference.')).toBeDefined();
});

it('принимает шесть цифр с панели и очищает поле после ошибки', async () => {
  const state = { step: 'locked', retryAt: 0 };
  const api = {
    initialize: vi.fn().mockResolvedValue(state),
    unlock: vi.fn().mockResolvedValue(state),
  };
  start.mockReturnValue({ api, terminate: vi.fn() });
  const ui = render(<SignIn config={{ apiUrl: '', wsUrl: '', adminKey: '' }} />);
  const input = (await ui.findByLabelText('PIN')) as HTMLInputElement;
  const digit = ui.getByText('4');
  fireEvent.click(digit);
  fireEvent.click(ui.getByLabelText('Очистить PIN'));
  expect(input.value).toBe('');
  for (let i = 0; i < 7; i++) fireEvent.click(digit);
  expect(input.value).toBe('444444');
  fireEvent.click(ui.getByText('Войти'));
  await ui.findByRole('alert');
  expect(api.unlock).toHaveBeenCalledExactlyOnceWith('444444');
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
});
