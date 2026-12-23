import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Admin from './Admin';

const api = vi.hoisted(() => ({ request: vi.fn(), sign: vi.fn() }));
vi.mock('./adminApi', () => ({ ...api, AccessDenied: class extends Error {} }));
vi.mock('./pwa', () => ({ registerShell: async () => undefined }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function login() {
  vi.useFakeTimers();
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PublicKeyCredential', vi.fn());
  vi.stubGlobal('Notification', { requestPermission: async () => 'granted' });
  vi.stubGlobal('navigator', { ...navigator, serviceWorker: {} });
  api.sign.mockResolvedValue({ ID: 'demo', Token: 'test', credential: 'fixture' });
  api.request.mockResolvedValue({ Rows: [], Limited: false });
  const ui = render(<Admin config={{ adminKey: 'fixture', apiUrl: '' }} />);
  await act(async () => {
    fireEvent.click(ui.getByText('Войти с Passkey'));
  });
  return ui;
}

it('опрашивает заявки только после включения и пока панель видна', async () => {
  const ui = await login();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
  await tick();
  expect(api.request).toHaveBeenCalledTimes(1);
  fireEvent.click(ui.getByText('Система'));
  expect(document.activeElement?.textContent).toBe('Система');
  await act(async () => {
    fireEvent.click(ui.getByText('Включить уведомления'));
  });
  await tick();
  expect(api.request).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(true);
  await tick();
  expect(api.request).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false);
  fireEvent.keyDown(window, { key: 'Tab' });
  await act(async () => {
    fireEvent.click(ui.getByText('Отключить'));
  });
  await tick();
  expect(api.request).toHaveBeenCalledTimes(2);
});
it('закрывает панель после трёх минут бездействия', async () => {
  const ui = await login();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(180000);
  });
  expect(ui.getByText('Войти с Passkey')).toBeDefined();
  expect(api.request).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ Action: 'logout' }),
  );
});
