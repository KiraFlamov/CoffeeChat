import { changedGroups, checkpoint, enqueue, exchange, preview } from './journal';
import { self } from './direct';
import type { Identity } from './vault';
import { synchronize } from './directory';
import { create, fromBinary, toBinary, fromJsonString, toJsonString } from '@bufbuild/protobuf';
import {
  AuthService,
  DeviceBindingSchema,
  EnrollmentStatus,
} from '@coffeechat/proto/coffeechat/v1/auth_pb';
import { ClientFrameSchema, ServerFrameSchema } from '@coffeechat/proto/coffeechat/v1/ws_pb';
import { createClient, Code, ConnectError } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import {
  bindingBytes,
  decode,
  digest,
  encode,
  hex,
  loginBytes,
  parseInvite,
  verifyApproval,
} from './protocol';
import { Vault } from './vault';
import { Reconnect } from './reconnect';

export interface AuthConfig {
  apiUrl: string;
  wsUrl: string;
  adminKey: string;
}
export type AuthView =
  | { step: 'invite' | 'locked'; retryAt: number }
  | { step: 'pending'; binding: string; fingerprint: string }
  | { step: 'connected'; device: string }
  | { step: 'expired' | 'offline' | 'disabled' | 'invalid' };

async function generate() {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  return crypto.subtle.exportKey('jwk', pair.privateKey);
}
async function sign(jwk: JsonWebKey, data: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('Ed25519', key, data));
}
function client(apiUrl: string) {
  return createClient(
    AuthService,
    createConnectTransport({ baseUrl: apiUrl, useBinaryFormat: true, defaultTimeoutMs: 12000 }),
  );
}
class Device {
  readonly vault: Vault;
  readonly rpc: ReturnType<typeof client>;
  readonly fingerprint: Promise<Uint8Array<ArrayBuffer>>;
  current?: Awaited<ReturnType<Vault['unlock']>>;
  socket: WebSocket | null = null;
  bearer = '';
  expires = 0;
  expired = false;
  stopped = false;
  revision = 0;
  connection = 0;
  readonly reconnect = new Reconnect();
  constructor(readonly config: AuthConfig) {
    this.rpc = client(config.apiUrl);
    this.vault = new Vault(config.apiUrl + '/' + config.adminKey);
    this.fingerprint = digest(decode(config.adminKey));
  }
  async initial(): Promise<AuthView> {
    const { exists, retryAt } = await this.vault.state();
    return { step: exists ? 'locked' : 'invite', retryAt };
  }
  async enroll(raw: string, pin: string) {
    const fp = await this.fingerprint;
    const inviteToken = parseInvite(raw, fp);
    const [login, mls] = await Promise.all([generate(), generate()]);
    if (!login.x || !mls.x || login.x === mls.x) throw Error('invalid');
    const start = await this.rpc.beginEnrollment({
      inviteToken,
      loginKey: decode(login.x),
      mlsKey: decode(mls.x),
    });
    const b = start.binding;
    if (
      !b ||
      encode(b.loginKey) !== login.x ||
      encode(b.mlsKey) !== mls.x ||
      start.statusToken.length !== 32 ||
      !start.challengeExpiresAt
    )
      throw Error('invalid');
    const proof = await sign(login, bindingBytes(fp, b, start.challenge));
    const identity = {
      login,
      mls,
      binding: toJsonString(DeviceBindingSchema, b),
      proof: encode(proof),
      statusToken: encode(start.statusToken),
      challengeUntil: Number(start.challengeExpiresAt.seconds) * 1000,
    };
    this.current = await this.vault.create(pin, identity);
  }
  async resume(): Promise<AuthView> {
    if (!this.current) return this.initial();
    if (this.expired) return { step: 'expired' };
    if (this.stopped) return { step: 'offline' };
    const { identity: d, key, salt, iv } = this.current;
    const fp = await this.fingerprint;
    const b = fromJsonString(DeviceBindingSchema, d.binding);
    const bytes = bindingBytes(fp, b);
    if (encode(b.loginKey) !== d.login.x || encode(b.mlsKey) !== d.mls.x) throw Error('invalid');
    let signature = d.approval;
    if (!signature) {
      const enrollmentId = b.enrollmentId;
      const status = await this.rpc
        .getEnrollmentStatus({
          enrollmentId,
          statusToken: decode(d.statusToken),
        })
        .catch((error: unknown) => {
          // После очистки по TTL сервер уже не может вернуть EXPIRED.
          if (error instanceof ConnectError && error.code === Code.Unauthenticated) return null;
          throw error;
        });
      if (!status) {
        this.expired = true;
        return { step: 'expired' };
      }
      let stage = status.status;
      if (stage === EnrollmentStatus.AWAITING_PROOF) {
        if (Date.now() >= d.challengeUntil) stage = EnrollmentStatus.EXPIRED;
        else
          stage = (
            await this.rpc.proveEnrollment({ enrollmentId, loginSignature: decode(d.proof) })
          ).status;
      }
      if (stage === EnrollmentStatus.EXPIRED) {
        this.expired = true;
        return { step: 'expired' };
      }
      if (
        stage === EnrollmentStatus.AWAITING_APPROVAL ||
        (!status.device && stage === EnrollmentStatus.APPROVED)
      ) {
        return { step: 'pending', binding: d.binding, fingerprint: hex(await digest(bytes)) };
      }
      const approved = status.device;
      if (
        stage !== EnrollmentStatus.APPROVED ||
        !approved?.binding ||
        encode(bindingBytes(fp, approved.binding)) !== encode(bytes)
      )
        throw Error('invalid');
      signature = encode(approved.adminSignature);
    }
    await verifyApproval(this.config.adminKey, signature, bytes);
    if (!d.approval) {
      // После проверки больше не нужны ни секрет чтения заявки, ни доказательство.
      this.current = await this.vault.save(
        { ...d, approval: signature, statusToken: '', proof: '' },
        key,
        salt,
        iv,
      );
    }
    const deviceId = b.deviceId;
    if (!this.bearer || Date.now() >= this.expires - 10000) {
      await this.disconnect();
      if (this.stopped) return { step: 'offline' };
      const req = await this.rpc.beginSession({ deviceId });
      const loginRequestId = req.loginRequestId;
      const loginSignature = await sign(
        d.login,
        loginBytes(fp, deviceId, loginRequestId, req.challenge),
      );
      if (this.stopped) return { step: 'offline' };
      const session = await this.rpc.completeSession({ deviceId, loginRequestId, loginSignature });
      this.bearer = session.bearerToken;
      this.expires = Number(session.expiresAt?.seconds ?? 0) * 1000;
      if (this.stopped) {
        await this.disconnect();
        return { step: 'offline' };
      }
    }
    try {
      const { ticket } = await this.rpc.issueWebSocketTicket({}, { headers: this.headers() });
      if (ticket.length !== 32 || this.stopped || this.expires <= Date.now())
        throw Error('invalid');
      await this.connect(ticket);
      return { step: 'connected', device: hex(deviceId) };
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }
  headers() {
    return { Authorization: 'Bearer ' + this.bearer };
  }
  async disconnect() {
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    if (!this.bearer) return;
    const headers = this.headers();
    this.bearer = '';
    await this.rpc.revokeSession({}, { headers, timeoutMs: 2500 }).catch(() => undefined);
  }
  connect(ticket: Uint8Array) {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.config.wsUrl.replace(/\/$/, '') + '/chat');
      this.socket = socket;
      socket.binaryType = 'arraybuffer';
      const fail = () => {
        clearTimeout(timer);
        socket.close();
        reject(Error('offline'));
      };
      const timer = setTimeout(fail, 12000);
      socket.onclose = fail;
      socket.onopen = () =>
        socket.send(
          new Uint8Array(
            toBinary(
              ClientFrameSchema,
              create(ClientFrameSchema, { payload: { case: 'authenticate', value: { ticket } } }),
            ),
          ),
        );
      socket.onmessage = (event) => {
        try {
          if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > 4096) return fail();
          const frame = fromBinary(ServerFrameSchema, new Uint8Array(event.data));
          if (frame.payload.case !== 'authenticated' || !frame.payload.value.expiresAt)
            return fail();
          clearTimeout(timer);
          this.revision++;
          this.connection++;
          this.reconnect.connected(this.expires);
          socket.onmessage = ({ data }) => {
            try {
              if (!(data instanceof ArrayBuffer) || data.byteLength > 4096) throw Error('invalid');
              if (
                fromBinary(ServerFrameSchema, new Uint8Array(data)).payload.case ===
                'journalChanged'
              )
                this.revision++;
            } catch {
              socket.close();
            }
          };
          socket.onclose = () => {
            if (!this.stopped && this.socket === socket) this.reconnect.failed();
          };
          resolve();
        } catch {
          fail();
        }
      };
    });
  }
}

let device: Device | undefined;
function active() {
  if (!device) throw Error('disabled');
  return device;
}
async function resume(): Promise<AuthView> {
  try {
    return await active().resume();
  } catch (error) {
    if (error instanceof Error && error.message === 'invalid') return { step: 'invalid' };
    const d = device;
    if (
      error instanceof ConnectError &&
      [Code.PermissionDenied, Code.Unauthenticated].includes(error.code)
    )
      return { step: 'invalid' };
    if (d?.current?.identity.approval && !d.stopped) {
      d.reconnect.failed();
      return { step: 'connected', device: hex(self(d.current.identity).deviceId) };
    }
    return { step: 'offline' };
  }
}
// Наружу передаём только код, без ответа сервера и исходного исключения.
function rejectAction(code: string): never {
  throw Error(code);
}
async function locked<T>(
  fn: (d: Device, identity: Identity, save: () => Promise<void>) => Promise<T>,
) {
  const d = active();
  try {
    return await navigator.locks.request('coffeechat-directory', async () => {
      const check = () => {
        if (d.stopped || !d.current?.identity.approval) throw Error('locked');
        return d.current;
      };
      let row = await d.vault.reload(check().key);
      const save = async () => {
        check();
        row = await d.vault.save(row.identity, row.key, row.salt, row.iv);
        check();
        d.current = row;
      };
      return fn(d, row.identity, save);
    });
  } catch {
    return rejectAction('directory');
  }
}
export const authApi = {
  async syncChats(peer?: string) {
    return locked(async (d, identity, save) => {
      if (!d.bearer) throw Error('offline');
      return synchronize(
        identity,
        d.config,
        await d.fingerprint,
        () => {
          if (d.stopped || !d.bearer) throw Error('offline');
          return { headers: d.headers() };
        },
        save,
        peer,
      );
    });
  },
  async journalStatus() {
    const d = active();
    return {
      revision: d.revision,
      connection: d.connection,
      online: !!d.bearer && d.socket?.readyState === WebSocket.OPEN,
    };
  },
  async queueText(group: string, text: string) {
    return locked(async (d, identity, save) => {
      const chat = identity.direct?.chats.find((c) => c.group === group);
      if (!chat) throw Error('invalid');
      await enqueue(identity, chat, text);
      await save();
      d.revision++;
      return preview(chat);
    });
  },
  async messages(sync: boolean) {
    // Отдельная блокировка на проход по одному чату. Ошибка в нём
    // не должна блокировать очередь остальных собеседников.
    const { local, points } = await locked(async (_d, identity) => {
      const chats = identity.direct?.chats ?? [];
      return { local: chats.map(preview), points: chats.map(checkpoint) };
    });
    if (!sync || !local.length) return local;
    const current = active();
    if (!current.bearer) return rejectAction('directory');
    let groups: Set<string>;
    let failed = false;
    try {
      groups = await changedGroups(points, current.config.apiUrl, current.headers());
    } catch {
      // Не задерживаем сохранённую очередь при сбое проверки остальных диалогов.
      groups = new Set(points.filter((p) => p.dirty).map((p) => p.group));
      failed = true;
    }
    if (!failed && !groups.size) return local;
    for (const group of groups) {
      try {
        await locked(async (d, identity, save) => {
          const chat = identity.direct?.chats.find((c) => c.group === group);
          if (!chat || !d.bearer) throw Error('offline');
          await exchange(identity, chat, d.config.apiUrl, d.headers(), save);
        });
      } catch {
        failed = true;
      }
    }
    if (failed) return rejectAction('directory');
    return locked(async (_d, identity) => (identity.direct?.chats ?? []).map(preview));
  },
  async initialize(config: AuthConfig): Promise<AuthView> {
    if (!config.adminKey || decode(config.adminKey).length !== 32) return { step: 'disabled' };
    device = new Device(config);
    return device.initial();
  },
  async validateInvite(raw: string) {
    parseInvite(raw, await active().fingerprint);
  },
  async enroll(raw: string, pin: string) {
    try {
      await active().enroll(raw, pin);
    } catch (e) {
      if (
        e instanceof ConnectError &&
        [Code.Unauthenticated, Code.InvalidArgument].includes(e.code)
      )
        return rejectAction('invite');
      if (e instanceof Error && ['invalid', 'storage', 'invite', 'pin'].includes(e.message))
        return rejectAction(e.message);
      return rejectAction('offline');
    }
    return resume();
  },
  async unlock(pin: string) {
    const d = active();
    try {
      d.current = await navigator.locks.request('coffeechat-pin', () => d.vault.unlock(pin));
    } catch {
      return d.initial();
    }
    return resume();
  },
  async networkRestored() {
    active().reconnect.restored();
  },
  async waitForRefresh() {
    await active().reconnect.wait();
  },
  async refresh() {
    const d = active();
    if (d.socket?.readyState === WebSocket.OPEN && Date.now() < d.expires - 10000) return null;
    // У разорванного сокета нет права повторно использовать билет.
    // Живую HTTP-сессию сохраняем, новый билет запрашивается в resume.
    if (d.stopped || device !== d) return null;
    const next = await resume();
    if (next.step === 'offline' && d.current?.identity.approval)
      return { step: 'connected' as const, device: hex(self(d.current.identity).deviceId) };
    return next;
  },
  async forgetExpired() {
    const d = active();
    if (!d.expired || !d.current) throw Error('invalid');
    await d.vault.removeExpired(d.current.iv);
    device = undefined;
  },
  async lock() {
    const d = device;
    device = undefined;
    if (d) {
      d.stopped = true;
      delete d.current;
      await d.disconnect();
    }
  },
};
