// The root certifies an ES256 credential. Each approval signs the digest of one device binding.
import { decode, digest, encode, hex } from './protocol';

const utf8 = (text: string) => new TextEncoder().encode(text);
const invalid = (): never => {
  throw Error('invalid');
};

// WebAuthn returns a DER ECDSA signature. WebCrypto expects two fixed-width integers.
function signature(raw: Uint8Array) {
  if (raw[0] !== 48 || raw[1] !== raw.length - 2 || raw.length > 72) return invalid();
  let offset = 2;
  const out = new Uint8Array(64);
  for (const end of [32, 64]) {
    if (raw[offset++] !== 2) return invalid();
    const length = raw[offset++] ?? 0;
    let part = raw.slice(offset, offset + length);
    offset += length;
    if (!length || part.length !== length || (part[0] ?? 255) >= 128) return invalid();
    if (part[0] === 0) {
      if ((part[1] ?? 0) < 128) return invalid();
      part = part.slice(1);
    }
    if (part.length > 32) return invalid();
    out.set(part, end - part.length);
  }
  if (offset !== raw.length) return invalid();
  return out;
}

export async function verifyDelegate(admin: CryptoKey, raw: Uint8Array, binding: Uint8Array) {
  try {
    if (raw.length > 8192) return invalid();
    const read = (bytes: Uint8Array) =>
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { Grant, Nonce, Data, Client, Signature } = read(raw);
    const { Origin, ID, Key, Certificate } = Grant;
    const url = new URL(Origin);
    if (
      url.origin !== Origin ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) ||
      !/^[0-9a-f]{64}$/.test(ID) ||
      !/^[\w-]+$/.test(Key) ||
      !/^[\d]+\.[\w-]{43}\.[\w-]{43}$/.test(Nonce)
    )
      return invalid();
    const grant = utf8(['coffeechat/grant/v1', Origin, ID, Key].join('\0'));
    if (!(await crypto.subtle.verify('Ed25519', admin, decode(Certificate), grant)))
      return invalid();
    const credential = await crypto.subtle.importKey(
      'spki',
      decode(Key),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const authData = decode(Data);
    const client = decode(Client);
    const c = read(client);
    const flags = authData[32] ?? 0;
    if (
      authData.length < 37 ||
      authData.length > 1024 ||
      client.length > 2048 ||
      (flags & 5) !== 5 ||
      (flags & 64) !== 0 ||
      (flags & 24) === 16 ||
      hex(authData.slice(0, 32)) !== hex(await digest(utf8(url.hostname))) ||
      c.origin !== Origin ||
      c.type !== 'webauthn.get' ||
      c.crossOrigin ||
      c.topOrigin
    )
      return invalid();
    const prefix = utf8('coffeechat/device/v1\0');
    const fp = binding.slice(prefix.length, prefix.length + 32);
    const challenge = await digest(
      new Uint8Array([
        ...utf8('coffeechat/admin/v1\0'),
        ...fp,
        ...utf8([Nonce, 'approve', hex(await digest(binding))].join('\0')),
      ]),
    );
    if (
      c.challenge !== encode(challenge) ||
      !(await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        credential,
        signature(decode(Signature)),
        new Uint8Array([...authData, ...(await digest(client))]),
      ))
    )
      return invalid();
  } catch {
    return invalid();
  }
}
