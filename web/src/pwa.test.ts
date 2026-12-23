import { afterEach, expect, it, vi } from 'vitest';
import { applyUpdate, watchShell } from './pwa';

class Worker extends EventTarget {
  state = 'installing';
  postMessage = vi.fn();
}
class Registration extends EventTarget {
  waiting: Worker | null = null;
  installing: Worker | null = null;
}
function browser(registration: Registration, controller: object | null) {
  const container = Object.assign(new EventTarget(), {
    controller,
    register: vi.fn().mockResolvedValue(registration),
  });
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
  return container;
}
afterEach(() => Reflect.deleteProperty(navigator, 'serviceWorker'));

function install(registration: Registration) {
  const worker = new Worker();
  registration.installing = worker;
  registration.dispatchEvent(new Event('updatefound'));
  worker.state = 'installed';
  worker.dispatchEvent(new Event('statechange'));
  return worker;
}

it('не предлагает обновление при первой установке', async () => {
  const registration = new Registration();
  browser(registration, null);
  const ready = vi.fn();
  watchShell(ready);
  await Promise.resolve();
  await Promise.resolve();
  install(registration);
  expect(ready).not.toHaveBeenCalled();
});

it('сообщает о скачанной версии, но не включает её сама', async () => {
  const registration = new Registration();
  browser(registration, {});
  const ready = vi.fn();
  watchShell(ready);
  await vi.waitFor(() => {
    install(registration);
    expect(ready).toHaveBeenCalled();
  });
  expect(ready.mock.lastCall?.[0].postMessage).not.toHaveBeenCalled();
});

it('находит версию, скачанную в прошлый раз', async () => {
  const registration = new Registration();
  registration.waiting = new Worker();
  browser(registration, {});
  const ready = vi.fn();
  watchShell(ready);
  await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(registration.waiting));
});

it('перезагружает вкладку только после смены версии', () => {
  const container = browser(new Registration(), {});
  const worker = new Worker();
  const reload = vi.fn();
  applyUpdate(worker as unknown as ServiceWorker, reload);
  expect(worker.postMessage).toHaveBeenCalledWith('activate');
  expect(reload).not.toHaveBeenCalled();
  container.dispatchEvent(new Event('controllerchange'));
  expect(reload).toHaveBeenCalledOnce();
});
