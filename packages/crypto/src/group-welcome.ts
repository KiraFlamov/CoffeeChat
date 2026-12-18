import * as m from 'ts-mls';
import { hex } from './protocol';

// RFC 9420 §5.1.1 SignWithLabel. Эта метка помещается в однобайтовый varint.
const label = new TextEncoder().encode('MLS 1.0 GroupInfoTBS');
const snapshotType = 0xff01;

export function groupSnapshot(data: Uint8Array) {
  return m.makeCustomExtension({ extensionType: snapshotType, extensionData: data });
}

// Вызывающий код проверяет привязки устройств и строит ожидаемый снимок.
// ts-mls 2.0.0 не возвращает signer. Проверяем ключ в рамках одного join,
// сохраняя исходную проверку каждой подписи, включая подписи листьев.
export async function joinWithOwner(
  params: Parameters<typeof m.joinGroupWithExtensions>[0],
  ownerKey: Uint8Array,
  expectedSnapshot: Uint8Array,
) {
  const { context } = params;
  const { cipherSuite } = context;
  const original = cipherSuite.signature;
  let verified = 0;
  const signature: typeof original = {
    sign: original.sign.bind(original),
    keygen: original.keygen.bind(original),
    async verify(key, data, sig) {
      if (!(await original.verify(key, data, sig))) return false;
      if (data[0] === label.length && label.every((b, i) => data[i + 1] === b)) {
        if (hex(key) !== hex(ownerKey)) throw Error('unexpected GroupInfo signer');
        verified++;
      }
      return true;
    },
  };
  const { state, groupInfoExtensions } = await m.joinGroupWithExtensions({
    ...params,
    context: { ...context, cipherSuite: { ...cipherSuite, signature } },
  });
  const snapshots = groupInfoExtensions.filter((e) => e.extensionType === snapshotType);
  const data = snapshots[0]?.extensionData;
  if (
    verified !== 1 ||
    snapshots.length !== 1 ||
    !(data instanceof Uint8Array) ||
    !expectedSnapshot.length ||
    hex(data) !== hex(expectedSnapshot)
  )
    throw Error('invalid GroupInfo snapshot');
  return state;
}
