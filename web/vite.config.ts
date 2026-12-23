import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

// Адреса API подставляются при сборке и в исходниках не хранятся.
const requiredEnv = ['VITE_API_URL', 'VITE_WS_URL'] as const;

export default defineConfig(({ command, mode }) => {
  const plugins = [
    react(),
    tailwindcss(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      // Манифесты чата и панели лежат в public/ и подключаются каждый на своей странице.
      manifest: false,
      injectRegister: false,
      injectManifest: {
        globPatterns: ['index.html', 'chat*', 'assets/*.{js,css,woff2,wasm}'],
        // Панель администратора офлайн не работает и в кеш чата не попадает.
        globIgnores: ['assets/Admin-*'],
      },
      devOptions: { enabled: true, type: 'module' },
    }),
  ];
  if (command === 'build') {
    // Сборка без адресов падает сразу, а не подставляет адрес по умолчанию.
    // Файлы .env ищутся там же, где их ищет сам Vite: в каталоге запуска (web/).
    const env = loadEnv(mode, '.', 'VITE_');
    const missing = requiredEnv.filter((name) => !env[name]);
    if (missing.length > 0) {
      throw new Error(
        `Не заданы переменные сборки: ${missing.join(', ')}. ` +
          'Адреса стенда берутся из вывода Terraform (api_url, ws_url).',
      );
    }
    const api = new URL(env.VITE_API_URL ?? '');
    const ws = new URL(env.VITE_WS_URL ?? '');
    if (!['https:', 'http:'].includes(api.protocol) || !['wss:', 'ws:'].includes(ws.protocol))
      throw new Error('Недопустимый протокол API или WebSocket');
    const policy = [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      // Оболочка регистрирует /sw.js, криптография работает в blob-воркере.
      "worker-src 'self' blob:",
      "style-src 'self'",
      "img-src 'self' data:",
      "manifest-src 'self'",
      "font-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      `connect-src 'self' ${api.origin} ${ws.origin}`,
    ].join('; ');
    plugins.push([
      {
        name: 'coffeechat-document-policy',
        transformIndexHtml: () => [
          {
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
            injectTo: 'head-prepend',
          },
          {
            tag: 'meta',
            attrs: { name: 'referrer', content: 'no-referrer' },
            injectTo: 'head-prepend',
          },
        ],
      },
    ]);
  }
  return {
    plugins,
    server: {
      // Порт закреплён: на этот origin настроен CORS локального сервера.
      port: 5173,
      strictPort: true,
    },
    worker: {
      format: 'es',
      // У blob URL нет базового пути для относительных импортов библиотек MLS.
      rolldownOptions: { output: { codeSplitting: false } },
    },
    test: {
      environment: 'jsdom',
    },
  };
});
