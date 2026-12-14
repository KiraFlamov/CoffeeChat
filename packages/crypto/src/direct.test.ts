import { create, toJsonString } from '@bufbuild/protobuf';
import { DeviceBindingSchema } from '@coffeechat/proto/coffeechat/v1/auth_pb';
import {
  PublicKeyPackageSchema,
  PendingWelcomeSchema,
} from '@coffeechat/proto/coffeechat/v1/directory_pb';
import { it, expect, vi } from 'vitest';
import { accept, initiate, generatePackage, suite, self, restore } from './direct';
import { decode } from './protocol';
async function identity() {
  const keys = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const mls = await crypto.subtle.exportKey('jwk', keys.privateKey);
  const b = create(DeviceBindingSchema, {
    deviceId: crypto.getRandomValues(new Uint8Array(16)),
    mlsKey: decode(mls.x ?? ''),
  });
  return {
    binding: toJsonString(DeviceBindingSchema, b),
    mls,
    login: {},
    proof: '',
    statusToken: '',
    challengeUntil: 0,
  };
}
it('joins the same epoch and rejects substitutions and expired packages', async () => {
  const a = await identity(),
    b = await identity(),
    c = await identity();
  const keys = await generatePackage(b, await suite());
  const p = create(PublicKeyPackageSchema, {
    packageRef: decode(keys.ref),
    data: decode(keys.data),
    expiresUnix: BigInt(keys.expires),
  });
  const { chat, welcome } = await initiate(a, self(b), p);
  const groupId = restore(chat).groupContext.groupId;
  const item = create(PendingWelcomeSchema, {
    groupId,
    packageRef: p.packageRef,
    welcome: decode(welcome),
  });
  const joined = await accept(b, self(a), item, keys);
  const auth = restore(chat).keySchedule.epochAuthenticator;
  expect(auth.length).toBe(32);
  expect(restore(joined).keySchedule.epochAuthenticator).toEqual(auth);
  await expect(initiate(a, self(c), p)).rejects.toThrow();
  await expect(accept(b, self(c), item, keys)).rejects.toThrow();
  await expect(
    accept(b, self(a), { ...item, groupId: new Uint8Array(16) }, keys),
  ).rejects.toThrow();
  item.welcome[50] = (item.welcome[50] ?? 0) ^ 1;
  await expect(accept(b, self(a), item, keys)).rejects.toThrow();
  const clock = vi.spyOn(Date, 'now').mockReturnValue((keys.expires + 10) * 1000);
  try {
    await expect(initiate(a, self(b), p)).rejects.toThrow();
  } finally {
    clock.mockRestore();
  }
});
