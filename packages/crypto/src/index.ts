import { wrap, type Endpoint, type Remote } from 'comlink';
import type { CryptoApi } from './api';
import WorkerConstructor from './worker.ts?worker&inline';

export { randomBytes } from './api';
export type { CryptoApi } from './api';

/** Запущенный воркер криптографии. */
export interface CryptoWorker {
  /** Функции воркера; каждая возвращает Promise. */
  readonly api: Remote<CryptoApi & typeof import('./auth').authApi>;
  /** Останавливает воркер. */
  terminate(): void;
}

/** Подключается к API криптографии на другом конце канала (воркер или MessagePort). */
export function connectCrypto(endpoint: Endpoint): Remote<CryptoApi> {
  return wrap<CryptoApi>(endpoint);
}

/** Запускает Web Worker с криптографией. Работает только в браузере. */
export function startCryptoWorker(): CryptoWorker {
  // В сборке Vite создаёт blob-воркер, наследующий CSP документа.
  const worker = new WorkerConstructor({ name: 'coffeechat-crypto' });
  return {
    api: wrap<CryptoApi & typeof import('./auth').authApi>(worker),
    terminate: () => worker.terminate(),
  };
}

export type { AuthView, AuthConfig } from './auth';
