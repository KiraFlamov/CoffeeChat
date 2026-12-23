import { expect, it } from 'vitest';
import { notificationPath, route } from './shellRoute';

const origin = 'https://chat.example';
const get = (path: string, mode: RequestMode = 'cors', method = 'GET') =>
  route({ url: new URL(path, origin).href, mode, method }, origin);

it('перехватывает только страницу чата и её статику', () => {
  expect(get('/', 'navigate')).toBe('page');
  expect(get('/assets/index-c_FoSQB6.js')).toBe('asset');
  expect(get('/chat.webmanifest')).toBe('asset');
  expect(get('/chat-192.png')).toBe('asset');
});

it.each([
  ['/admin', 'navigate'],
  ['/admin/', 'navigate'],
  ['/?status', 'navigate'],
  ['/?admin', 'navigate'],
  ['/index.html', 'navigate'],
  ['/admin.webmanifest', 'cors'],
  ['/admin-192.png', 'no-cors'],
  ['/assets/index-a.js?x=1', 'cors'],
  ['/coffeechat.v1.JournalService/CheckJournals', 'cors'],
  ['/sw.js', 'same-origin'],
  ['https://other.example/assets/a.js', 'cors'],
] as const)('не трогает %s', (path, mode) => {
  expect(get(path, mode)).toBeNull();
});

it('не трогает запросы с телом', () => {
  expect(get('/', 'cors', 'POST')).toBeNull();
  expect(get('/admin-api', 'cors', 'POST')).toBeNull();
});

it('разделяет переходы из уведомлений панели и переписки', () => {
  expect(notificationPath('coffeechat-enrollment')).toBe('/admin/');
  expect(notificationPath('coffeechat-message')).toBe('/');
  expect(notificationPath('https://other.example')).toBe('/');
});
