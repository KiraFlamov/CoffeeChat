import { create, toBinary, fromBinary } from '@bufbuild/protobuf';
import {
  GroupCommitContextSchema,
  GroupChangeSchema,
  GroupAction,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import { signLeave, verifyLeave } from './group-leave';
import * as m from 'ts-mls';
import { expect, it } from 'vitest';
import { groupSnapshot, joinWithOwner } from './group-welcome';

it('участник завершает выход без владельца, владелец догоняет новую эпоху', async () => {
  const cipherSuite = await m.getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519');
  // Проверка возможностей библиотеки. Доверие к устройствам здесь задано тестом.
  const context = { cipherSuite, authService: m.unsafeTestingAuthenticationService };
  const bytes = (s: string) => new TextEncoder().encode(s);
  const groupId = new Uint8Array(16).fill(9);
  const make = (name: number) =>
    m.generateKeyPackage({
      cipherSuite,
      credential: {
        credentialType: m.defaultCredentialTypes.basic,
        identity: new Uint8Array(16).fill(name),
      },
    });
  const owner = await make(1),
    member = await make(2),
    leaving = await make(3);
  const state = await m.createGroup({
    context,
    groupId,
    keyPackage: owner.publicPackage,
    privateKeyPackage: owner.privatePackage,
  });
  const snapshot = bytes('owner|member|leaving|join-1');
  const created = await m.createCommit({
    context,
    state,
    groupInfoExtensions: [groupSnapshot(snapshot)],
    ratchetTreeExtension: true,
    extraProposals: await Promise.all(
      [member, leaving].map(({ publicPackage }) =>
        m.processKeyPackage({ context, state, keyPackage: publicPackage }),
      ),
    ),
  });
  const welcome = created.welcome?.welcome;
  if (!welcome) throw Error('missing welcome');
  const ownerKey = owner.publicPackage.leafNode.signaturePublicKey;
  const join = (keys: typeof member, key = ownerKey, expected = snapshot) =>
    joinWithOwner(
      {
        context,
        welcome,
        keyPackage: keys.publicPackage,
        privateKeys: keys.privatePackage,
      },
      key,
      expected,
    );
  await expect(join(member, leaving.publicPackage.leafNode.signaturePublicKey)).rejects.toThrow(
    'unexpected GroupInfo signer',
  );
  await expect(join(member, ownerKey, bytes('other'))).rejects.toThrow(
    'invalid GroupInfo snapshot',
  );
  const online = await join(member),
    departed = await join(leaving);
  expect(m.getLeafNodeAt(online, 2).signaturePublicKey).toEqual(
    leaving.publicPackage.leafNode.signaturePublicKey,
  );

  const login = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const loginKey = new Uint8Array(await crypto.subtle.exportKey('raw', login.publicKey));
  const fp = new Uint8Array(32).fill(4);
  const deviceId = new Uint8Array(16).fill(3),
    joinId = new Uint8Array(16).fill(5);
  const request = await signLeave(fp, groupId, deviceId, joinId, login.privateKey);
  const ownerId = new Uint8Array(16).fill(1);
  const change = create(GroupChangeSchema, {
    action: GroupAction.REMOVE,
    targetDevice: deviceId,
    ownerAfter: ownerId,
    membersAfter: [ownerId, new Uint8Array(16).fill(2)],
    joinIdsAfter: [joinId, joinId],
  });
  const proof = toBinary(
    GroupCommitContextSchema,
    create(GroupCommitContextSchema, {
      messageId: new Uint8Array(16).fill(7),
      change: toBinary(GroupChangeSchema, change),
      leave: request,
    }),
  );
  const verify = (r: typeof request) => verifyLeave(fp, groupId, deviceId, joinId, loginKey, r);
  await verify(request);
  await expect(verify({ ...request, joinId: new Uint8Array(16) })).rejects.toThrow();
  await expect(verify({ ...request, signature: new Uint8Array(64) })).rejects.toThrow();
  await expect(verify({ ...request, requestId: new Uint8Array(16) })).rejects.toThrow();
  const removal = await m.createCommit({
    context,
    state: online,
    authenticatedData: proof,
    wireAsPublicMessage: false,
    extraProposals: [{ proposalType: m.defaultProposalTypes.remove, remove: { removed: 2 } }],
  });
  const applied = await m.processMessage({
    context,
    state: created.newState,
    message: removal.commit,
    callback(event) {
      if (event.kind !== 'commit' || event.proposals.length !== 1) return 'reject';
      const p = event.proposals[0]?.proposal;
      return p && 'remove' in p && p.remove.removed === 2 ? 'accept' : 'reject';
    },
  });
  if (applied.kind !== 'newState' || applied.actionTaken !== 'accept')
    throw Error('remove rejected');
  expect(applied.senderLeafIndex).toBe(1);
  expect(applied.aad).toEqual(proof);
  const accepted = fromBinary(GroupCommitContextSchema, applied.aad);
  if (!accepted.leave) throw Error('missing proof');
  await verify(accepted.leave);
  expect(applied.newState.groupContext.epoch).toBe(2n);
  const { message } = await m.createApplicationMessage({
    context,
    state: removal.newState,
    message: bytes('after'),
  });
  expect(await m.processMessage({ context, state: applied.newState, message })).toMatchObject({
    kind: 'applicationMessage',
    message: bytes('after'),
  });
  await expect(m.processMessage({ context, state: departed, message })).rejects.toThrow();
});
