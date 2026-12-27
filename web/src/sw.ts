/// <reference lib="webworker" />
import { cleanupOutdatedCaches, matchPrecache, precache } from 'workbox-precaching';
import { route, notificationPath } from './shellRoute';

// Service Worker хранит только статическую оболочку чата по списку сборки.
// Ключей, переписки, ответов API и панели администратора в Cache Storage нет.
declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Parameters<typeof precache>[0];
};

/** Дольше ждать страницу из сети не нужно: есть рабочая копия оболочки. */
const pageTimeoutMs = 4000;

precache(self.__WB_MANIFEST);
cleanupOutdatedCaches();

async function page(request: Request) {
  let answer: Response | undefined;
  try {
    answer = await fetch(request, { signal: AbortSignal.timeout(pageTimeoutMs) });
    if (answer.ok) return answer;
  } catch {
    // Сети нет или она не отвечает — ниже берём сохранённую страницу.
  }
  return (await matchPrecache('/index.html')) ?? answer ?? Response.error();
}

self.addEventListener('fetch', (event) => {
  const kind = route(event.request, self.location.origin);
  if (kind === 'page') event.respondWith(page(event.request));
  if (kind === 'asset')
    event.respondWith(matchPrecache(event.request).then((saved) => saved ?? fetch(event.request)));
});

// Новая версия ждёт согласия: страница присылает это сообщение по кнопке «Обновить».
self.addEventListener('message', (event) => {
  if (event.data === 'activate') void self.skipWaiting();
});

self.addEventListener('push', (event) => {
  // Never display the payload, including when the provider sends unexpected data.
  event.waitUntil(
    self.registration.showNotification('CoffeeChat', {
      body: 'Новое сообщение',
      tag: 'coffeechat-message',
      icon: '/chat-192.png',
    }),
  );
});

async function openDestination(tag: string) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const root = new URL(notificationPath(tag), self.location.origin).href;
  const chat = windows.find((client) => client.url === root);
  if (chat) {
    try {
      await chat.focus();
      return;
    } catch {
      /* The tab may have closed. */
    }
  }
  await self.clients.openWindow(root);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openDestination(event.notification.tag));
});
