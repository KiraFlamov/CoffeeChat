import { getCiphersuiteImpl } from 'ts-mls';
import { expect, it } from 'vitest';

it('загружает набор шифров CoffeeChat из установленного пакета MLS', async () => {
  const ciphersuite = await getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519');

  expect(ciphersuite.id).toBe(1);
});
