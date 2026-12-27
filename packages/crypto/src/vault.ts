import type { DirectData } from './direct';
import { argon2id } from 'hash-wasm';

export interface Identity {
  displayName?: string;
  avatarId?: number;
  privacy?: {
    online: boolean;
    typing: boolean;
    revision: string;
    pending?: { online?: boolean; typing?: boolean; request: string };
  };
  events?: boolean;
  privateReads?: boolean;
  groups?: import('./groups').Room[];
  creating?: import('./group-create').Creation;
  direct?: DirectData;
  login: JsonWebKey;
  mls: JsonWebKey;
  binding: string;
  proof: string;
  statusToken: string;
  challengeUntil: number;
  approval?: string;
}
interface RecordV1 {
  salt: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
  failures: number;
  retryAt: number;
}

async function derive(pin: string, salt: Uint8Array) {
  if (!/^\d{6}$/.test(pin)) throw Error('pin');
  const bytes = await argon2id({
    password: pin,
    salt,
    iterations: 3,
    memorySize: 65536,
    parallelism: 1,
    hashLength: 32,
    outputType: 'binary',
  });
  try {
    return await crypto.subtle.importKey(
      'raw',
      bytes as Uint8Array<ArrayBuffer>,
      'AES-GCM',
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    bytes.fill(0);
  }
}

export function delay(failures: number) {
  return failures < 5 ? 0 : Math.min(300, 5 * 2 ** (failures - 5)) * 1000;
}

export class Vault {
  private db: Promise<IDBDatabase>;
  private aad: Uint8Array<ArrayBuffer>;
  constructor(scope: string) {
    this.aad = new TextEncoder().encode('coffeechat/v1/' + scope);
    this.db = new Promise((resolve, reject) => {
      const req = indexedDB.open('coffeechat/' + scope, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('vault');
      req.onerror = () => reject(Error('storage'));
      req.onsuccess = () => resolve(req.result);
    });
  }

  // Запись только при неизменном IV. Другая вкладка не может затереть новую регистрацию.
  private async access(change?: (value: RecordV1 | undefined) => RecordV1 | null) {
    const db = await this.db;
    return new Promise<RecordV1 | undefined>((resolve, reject) => {
      const tx = db.transaction('vault', change ? 'readwrite' : 'readonly');
      const store = tx.objectStore('vault');
      const read = store.get('device');
      let value: RecordV1 | undefined;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(Error('storage'));
      read.onsuccess = () => {
        value = read.result;
        if (!change) return;
        try {
          const next = change(value);
          if (next) store.put(next, 'device');
          else store.delete('device');
        } catch {
          tx.abort();
        }
      };
    });
  }
  async state() {
    const row = await this.access();
    return { exists: !!row, retryAt: row?.retryAt ?? 0 };
  }

  async create(pin: string, identity: Identity) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await derive(pin, salt);
    return this.save(identity, key, salt);
  }

  async save(
    identity: Identity,
    key: CryptoKey,
    salt: Uint8Array<ArrayBuffer>,
    previous?: Uint8Array,
  ) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify(identity));
    try {
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: this.aad },
        key,
        data,
      );
      await this.access((old) => {
        if (String(old?.iv) !== String(previous)) throw Error('changed');
        return { salt, iv, ciphertext, failures: old?.failures ?? 0, retryAt: old?.retryAt ?? 0 };
      });
      return { identity, key, salt, iv };
    } finally {
      data.fill(0);
    }
  }

  async reload(key: CryptoKey) {
    const row = await this.access();
    if (!row) throw Error('storage');
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: row.iv, additionalData: this.aad },
      key,
      row.ciphertext,
    );
    try {
      return {
        identity: JSON.parse(new TextDecoder().decode(data)) as Identity,
        iv: row.iv,
        key,
        salt: row.salt,
      };
    } finally {
      new Uint8Array(data).fill(0);
    }
  }

  async unlock(pin: string) {
    const row = await this.access();
    if (!row || row.retryAt > Date.now()) throw Error('pin');
    const key = await derive(pin, row.salt);
    let data: ArrayBuffer;
    try {
      data = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: row.iv, additionalData: this.aad },
        key,
        row.ciphertext,
      );
    } catch {
      await this.access((old) => {
        if (!old || String(old.iv) !== String(row.iv)) throw Error('changed');
        const failures = old.failures + 1;
        return { ...old, failures, retryAt: Date.now() + delay(failures) };
      });
      throw Error('pin');
    }
    try {
      await this.access((old) => {
        if (!old || String(old.iv) !== String(row.iv) || old.retryAt > Date.now())
          throw Error('changed');
        return { ...old, failures: 0, retryAt: 0 };
      });
      return {
        identity: JSON.parse(new TextDecoder().decode(data)) as Identity,
        iv: row.iv,
        key,
        salt: row.salt,
      };
    } finally {
      new Uint8Array(data).fill(0);
    }
  }

  async removeExpired(iv: Uint8Array) {
    await this.access((old) => {
      if (!old || String(old.iv) !== String(iv)) throw Error('changed');
      return null;
    });
  }
}
