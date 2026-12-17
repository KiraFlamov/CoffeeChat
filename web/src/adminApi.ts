const text = (s: string) => new TextEncoder().encode(s);
const hash = async (b: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(b)));
const hex = (b: Uint8Array) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
const encode = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
const decode = (s: string) =>
  Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
export interface Row {
  Kind: string;
  ID: string;
  Detail: string;
  Fingerprint: string;
  At: string;
}
export interface Reply {
  Token: string;
  Nonce: string;
  Rows: Row[];
  Limited: boolean;
  Invite: string;
}
export interface Config {
  apiUrl: string;
  adminKey: string;
}
export class AccessDenied extends Error {}
export async function request(config: Config, body: Record<string, string>): Promise<Reply> {
  const res = await fetch(config.apiUrl + '/admin-api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 403)
    throw new AccessDenied('Нет доступа. Проверьте привязку Passkey или войдите заново.');
  if (!res.ok)
    throw Error(
      res.status === 409
        ? 'Запись изменилась. Обновите список.'
        : 'Панель недоступна. Проверьте подключение и адрес сервера.',
    );
  return res.json();
}
export async function pair() {
  const key = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'CoffeeChat Admin' },
      user: {
        name: 'admin-' + new Date().toISOString().slice(0, 16),
        displayName: 'CoffeeChat Admin',
        id: crypto.getRandomValues(new Uint8Array(32)),
      },
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      attestation: 'none',
      timeout: 90000,
    },
  })) as PublicKeyCredential | null;
  if (!key) throw Error('Создание отменено.');
  const response = key.response as AuthenticatorAttestationResponse;
  const spki = response.getPublicKey?.();
  if (!spki || response.getPublicKeyAlgorithm() !== -7)
    throw Error('Нужен Passkey с поддержкой ES256.');
  const grant = {
    Origin: location.origin,
    ID: hex(await hash(new Uint8Array(key.rawId))),
    Key: encode(spki),
  };
  const fp = hex(
    await hash(text(['coffeechat/grant/v1', grant.Origin, grant.ID, grant.Key].join('\0'))),
  );
  return { fp, code: encode(text(JSON.stringify(grant)).buffer) };
}
export async function sign(
  config: Config,
  Action: string,
  Target = '',
  Enrollment = '',
  credential = '',
) {
  const { Nonce } = await request(config, { Action: 'challenge' });
  const fp = await hash(decode(config.adminKey));
  const challenge = await hash(
    new Uint8Array([
      ...text('coffeechat/admin/v1\0'),
      ...fp,
      ...text([Nonce, Action, Target].join('\0')),
    ]),
  );
  const key = (await navigator.credentials.get({
    publicKey: {
      challenge,
      userVerification: 'required',
      timeout: 90000,
      allowCredentials: credential ? [{ type: 'public-key', id: decode(credential) }] : [],
    },
  })) as PublicKeyCredential | null;
  if (!key) throw Error('Действие отменено.');
  const resp = key.response as AuthenticatorAssertionResponse;
  const ID = hex(await hash(new Uint8Array(key.rawId)));
  const reply = await request(config, {
    Action,
    Target,
    Nonce,
    Enrollment,
    ID,
    Data: encode(resp.authenticatorData),
    Client: encode(resp.clientDataJSON),
    Signature: encode(resp.signature),
  });
  return { ...reply, credential: encode(key.rawId), ID };
}
