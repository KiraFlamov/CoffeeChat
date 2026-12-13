import { create } from '@bufbuild/protobuf';
import { DeviceBindingSchema } from '@coffeechat/proto/coffeechat/v1/auth_pb';
import { describe, it, expect } from 'vitest';
import { bindingBytes, loginBytes, encode, parseInvite, hex, verifyApproval } from './protocol';
import { delay } from './vault';

const bytes = (value: number, length = 32) => new Uint8Array(length).fill(value);
const fp = bytes(1);
const b = create(DeviceBindingSchema, {
  inviteId: bytes(2, 16),
  enrollmentId: bytes(3, 16),
  userId: bytes(4, 16),
  deviceId: bytes(5, 16),
  loginKey: bytes(6),
  mlsKey: bytes(7),
});
describe('Контракт авторизации', () => {
  it('проверяет подпись администратора и отвергает подмену ключа MLS, стенда и подписи', async () => {
    const makeKey = async () =>
      (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const admin = await makeKey();
    const raw = async (key: CryptoKey) =>
      encode(new Uint8Array(await crypto.subtle.exportKey('raw', key)));
    const adminKey = await raw(admin.publicKey);
    const data = bindingBytes(fp, b);
    const sig = encode(new Uint8Array(await crypto.subtle.sign('Ed25519', admin.privateKey, data)));
    await verifyApproval(adminKey, sig, data);
    await expect(
      verifyApproval(adminKey, sig, bindingBytes(fp, { ...b, mlsKey: bytes(19) })),
    ).rejects.toThrow('invalid');
    await expect(verifyApproval(await raw((await makeKey()).publicKey), sig, data)).rejects.toThrow(
      'invalid',
    );
    await expect(verifyApproval(adminKey, encode(bytes(0, 64)), data)).rejects.toThrow('invalid');
    await expect(verifyApproval(adminKey, '', data)).rejects.toThrow('invalid');
  });
  it('формирует подписываемые байты в порядке сервера', () => {
    const header = (name: string) =>
      hex(new TextEncoder().encode('coffeechat/' + name + '/v1')) + '00' + '01'.repeat(32);
    const fields =
      ['02', '03', '04', '05'].map((s) => s.repeat(16)).join('') +
      '06'.repeat(32) +
      '07'.repeat(32);
    expect(hex(bindingBytes(fp, b))).toBe(header('device') + fields);
    expect(hex(bindingBytes(fp, b, bytes(8)))).toBe(header('enroll') + fields + '08'.repeat(32));
    expect(hex(loginBytes(fp, b.deviceId, bytes(9, 16), bytes(8)))).toBe(
      header('login') + '05'.repeat(16) + '09'.repeat(16) + '08'.repeat(32),
    );
  });
  it('отклоняет короткие ID и неверные challenge', () => {
    expect(() => bindingBytes(fp, { ...b, inviteId: bytes(2, 15) })).toThrow();
    expect(() => loginBytes(fp, b.deviceId, b.enrollmentId, bytes(1, 31))).toThrow();
  });
  it('сверяет стенд и канонический base64url', () => {
    const token = bytes(255);
    const invite = JSON.stringify({ invite_token: encode(token), admin_fingerprint: hex(fp) });
    expect(parseInvite(invite, fp)).toEqual(token);
    expect(() => parseInvite(invite, bytes(2))).toThrow();
    expect(() => parseInvite(invite.replace(encode(token), encode(token) + '='), fp)).toThrow();
  });
  it('ограничивает частоту попыток после пятой ошибки', () => {
    expect([4, 5, 6, 7, 30].map(delay)).toEqual([0, 5000, 10000, 20000, 300000]);
  });
});
