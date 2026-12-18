import { verifyDelegate } from './delegation';
import type { DeviceBinding } from '@coffeechat/proto/coffeechat/v1/auth_pb';

export function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
    c.charCodeAt(0),
  );
}
export function encode(value: Uint8Array) {
  return btoa(String.fromCharCode(...value))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}
export function id(value: string) {
  if (!/^[a-f0-9]{32}$/.test(value)) throw Error('invalid');
  return Uint8Array.from(value.match(/../g) ?? [], (s) => parseInt(s, 16));
}
export function hex(value: Uint8Array) {
  return Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function digest(value: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(value)));
}
export function parseInvite(raw: string, fingerprint: Uint8Array) {
  try {
    const invite = JSON.parse(raw);
    const token = decode(invite.invite_token);
    if (
      token.length === 32 &&
      encode(token) === invite.invite_token &&
      invite.admin_fingerprint === hex(fingerprint)
    )
      return token;
  } catch {
    /* Неверный формат инвайта. */
  }
  throw Error('invite');
}

function message(label: string, fp: Uint8Array, ...fields: Uint8Array[]) {
  if (fp.length !== 32) throw Error('invalid');
  return new Uint8Array([
    ...new TextEncoder().encode('coffeechat/' + label + '/v1\0'),
    ...fp,
    ...fields.flatMap((v) => Array.from(v)),
  ]);
}
export function bindingBytes(fp: Uint8Array, b: DeviceBinding, challenge?: Uint8Array) {
  const ids = [b.inviteId, b.enrollmentId, b.userId, b.deviceId];
  if (
    ids.some((id) => id.length !== 16) ||
    b.loginKey.length !== 32 ||
    b.mlsKey.length !== 32 ||
    (challenge && challenge.length !== 32)
  )
    throw Error('invalid');
  return message(
    challenge ? 'enroll' : 'device',
    fp,
    ...ids,
    b.loginKey,
    b.mlsKey,
    ...(challenge ? [challenge] : []),
  );
}
export async function verifyApproval(
  adminKey: string,
  signature: string,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const raw = decode(signature);
  const admin = await crypto.subtle.importKey('raw', decode(adminKey), 'Ed25519', false, [
    'verify',
  ]);
  if (raw.length !== 64) return verifyDelegate(admin, raw, bytes);
  if (!(await crypto.subtle.verify('Ed25519', admin, raw, bytes))) throw Error('invalid');
}

export function loginBytes(
  fp: Uint8Array,
  device: Uint8Array,
  id: Uint8Array,
  challenge: Uint8Array,
) {
  if (device.length !== 16 || id.length !== 16 || challenge.length !== 32) throw Error('invalid');
  return message('login', fp, device, id, challenge);
}

export function leaveBytes(
  fp: Uint8Array,
  group: Uint8Array,
  device: Uint8Array,
  join: Uint8Array,
  request: Uint8Array,
) {
  const fields = [group, device, join, request];
  if (fields.some((id) => id.length !== 16)) throw Error('invalid leave');
  return message('leave', fp, ...fields);
}
