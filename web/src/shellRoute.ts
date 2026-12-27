/** Что Service Worker делает с запросом. null — не вмешивается. */
export type ShellRoute = 'page' | 'asset' | null;

const assets = /^\/(assets\/[\w-]+\.(js|css|woff2|wasm)|chat\.webmanifest|chat-\d+\.png)$/;

/**
 * Перехватываем только корень чата и его статику. API, WebSocket, /admin,
 * адреса с параметрами и чужие сайты всегда идут мимо кеша.
 */
export function route(
  request: Pick<Request, 'method' | 'mode' | 'url'>,
  origin: string,
): ShellRoute {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== origin || url.search) return null;
  if (request.mode === 'navigate') return url.pathname === '/' ? 'page' : null;
  return assets.test(url.pathname) ? 'asset' : null;
}

export const adminNotificationTag = 'coffeechat-enrollment';
export function notificationPath(tag: string) {
  return tag === adminNotificationTag ? '/admin/' : '/';
}
