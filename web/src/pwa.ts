/** Один Service Worker на весь сайт: его используют чат, панель и диагностика. */
export function registerShell(): Promise<ServiceWorkerRegistration> {
  // При разработке vite-plugin-pwa отдаёт исходник модулем по своему адресу.
  return import.meta.env.DEV
    ? navigator.serviceWorker.register('/dev-sw.js?dev-sw', { type: 'module' })
    : navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
}

/** Подключает манифест чата. У панели администратора свой манифест и своя установка. */
export function linkChatManifest() {
  for (const [rel, href] of [
    ['manifest', '/chat.webmanifest'],
    ['apple-touch-icon', '/chat-180.png'],
  ] as const) {
    const link = document.createElement('link');
    link.rel = rel;
    link.href = href;
    document.head.append(link);
  }
}

/**
 * Регистрирует оболочку и сообщает о скачанной новой версии.
 * Новая версия не включается сама: старая работает, пока её не заменит applyUpdate.
 */
export function watchShell(ready: (worker: ServiceWorker) => void): () => void {
  let stopped = false;
  if ('serviceWorker' in navigator)
    void registerShell()
      .then((registration) => {
        const offer = (worker: ServiceWorker | null) => {
          // Без controller это первая установка, обновлять нечего.
          if (!stopped && worker && navigator.serviceWorker.controller) ready(worker);
        };
        offer(registration.waiting);
        registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          worker?.addEventListener('statechange', () => {
            if (worker.state === 'installed') offer(worker);
          });
        });
      })
      // Без Service Worker чат работает, недоступны только офлайн-запуск и установка.
      .catch(() => undefined);
  return () => {
    stopped = true;
  };
}

/** Включает новую версию и перезагружает только эту вкладку. Остальные не прерываются. */
export function applyUpdate(worker: ServiceWorker, reload = () => location.reload()) {
  navigator.serviceWorker.addEventListener('controllerchange', () => reload(), { once: true });
  worker.postMessage('activate');
}
