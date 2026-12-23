import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CryptoWorker } from '@coffeechat/crypto';
import { PushSettings } from './PushSettings';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});
function setup(subscription = '') {
  const requestPermission = vi.fn().mockResolvedValue('granted');
  vi.stubGlobal('Notification', { permission: 'default', requestPermission });
  vi.stubGlobal('PushManager', vi.fn());
  const key = new Uint8Array(65);
  const sub = {
    endpoint: 'https://web.push.apple.com/test',
    options: { applicationServerKey: key.buffer },
    getKey: (id: string) => new ArrayBuffer(id === 'auth' ? 16 : 65),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const close = vi.fn();
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValue(subscription ? sub : null),
    subscribe: vi.fn().mockResolvedValue(sub),
  };
  const reg = { active: true, pushManager, getNotifications: async () => [{ close }] };
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { getRegistration: async () => reg },
    configurable: true,
  });
  const changePush = vi.fn().mockResolvedValue('1234');
  const worker = { current: { api: { changePush } } as unknown as CryptoWorker };
  const update = vi.fn();
  const settings = {
    publicKey: key,
    subscription,
    pending: false,
    online: false,
    typing: false,
    onlineAvailable: false,
    typingAvailable: false,
  };
  const ui = render(
    <PushSettings worker={worker} lang="ru" offline={false} settings={settings} update={update} />,
  );
  return { requestPermission, pushManager, ui, sub, changePush, update, close };
}
it('запрашивает разрешение только по нажатию и не подписывается при отказе', async () => {
  const { ui, requestPermission, pushManager, changePush } = setup();
  requestPermission.mockResolvedValue('denied');
  expect(requestPermission).not.toHaveBeenCalled();
  fireEvent.click(ui.getByText('Включить уведомления'));
  await ui.findByRole('alert');
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(pushManager.subscribe).not.toHaveBeenCalled();
  expect(changePush).not.toHaveBeenCalled();
});
it('связывает подписку с ключом сервера после согласия', async () => {
  const { ui, changePush, update, pushManager } = setup();
  fireEvent.click(ui.getByText('Включить уведомления'));
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array(65),
  });
  expect(changePush).toHaveBeenCalledWith({
    endpoint: 'https://web.push.apple.com/test',
    p256dh: new Uint8Array(65),
    auth: new Uint8Array(16),
  });
});
it('при сбое отзыва на сервере удаляет локальную подписку и закрывает уведомление', async () => {
  const { ui, sub, changePush, close } = setup('1234');
  changePush.mockRejectedValue(Error('offline'));
  fireEvent.click(ui.getByText('Отключить уведомления'));
  await ui.findByRole('alert');
  expect(changePush).toHaveBeenCalledWith({ unbind: '1234' });
  expect(sub.unsubscribe).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
