/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ADMIN_PUBLIC_KEY?: string;
  /** Адрес HTTP API. */
  readonly VITE_API_URL?: string;
  /** Адрес WebSocket. */
  readonly VITE_WS_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
