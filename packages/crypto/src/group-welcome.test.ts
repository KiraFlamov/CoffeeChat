import { create, toBinary } from '@bufbuild/protobuf';
import {
  GroupAction,
  GroupChangeSchema,
  GroupCommitContextSchema,
  ReadGroupWelcomesResponseSchema,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import * as m from 'ts-mls';
import { expect, it } from 'vitest';
import { groupSnapshot, joinWithOwner } from './group-welcome';

function required(value: Uint8Array | undefined) {
  if (!value) throw Error('missing fixture value');
  return value;
}

it('передаёт подписанный контекст Create для десяти устройств', async () => {
  const cipherSuite = await m.getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519');
  const context = { cipherSuite, authService: m.unsafeTestingAuthenticationService };
  const ids = Array.from({ length: 10 }, (_, i) => new Uint8Array(16).fill(i + 1));
  const keys = await Promise.all(
    ids.map((identity) =>
      m.generateKeyPackage({
        cipherSuite,
        credential: { credentialType: m.defaultCredentialTypes.basic, identity },
      }),
    ),
  );
  const [owner, ...peers] = keys;
  const last = peers.at(-1);
  if (!owner || !last) throw Error('missing fixture');
  const groupId = crypto.getRandomValues(new Uint8Array(16));
  const messageId = crypto.getRandomValues(new Uint8Array(16));
  const state = await m.createGroup({
    context,
    groupId,
    keyPackage: owner.publicPackage,
    privateKeyPackage: owner.privatePackage,
  });
  const devices = keys.map((k, i) => ({
    binding: {
      deviceId: required(ids[i]),
      userId: required(ids[i]),
      enrollmentId: required(ids[i]),
      inviteId: required(ids[i]),
      loginKey: new Uint8Array(32),
      mlsKey: k.publicPackage.leafNode.signaturePublicKey,
    },
    adminSignature: new Uint8Array(64),
  }));
  const packageRefs = await Promise.all(
    peers.map((p) => m.makeKeyPackageRef(p.publicPackage, cipherSuite.hash)),
  );
  const change = toBinary(
    GroupChangeSchema,
    create(GroupChangeSchema, {
      action: GroupAction.CREATE,
      ownerAfter: required(ids[0]),
      membersAfter: ids,
      joinIdsAfter: ids.map(() => messageId),
      packageRefs,
    }),
  );
  const snapshot = toBinary(
    GroupCommitContextSchema,
    create(GroupCommitContextSchema, {
      messageId,
      change,
      additions: devices.slice(1),
    }),
  );
  const { welcome } = await m.createCommit({
    context,
    state,
    ratchetTreeExtension: true,
    authenticatedData: snapshot,
    groupInfoExtensions: [groupSnapshot(snapshot)],
    extraProposals: await Promise.all(
      peers.map((p) => m.processKeyPackage({ context, state, keyPackage: p.publicPackage })),
    ),
  });
  if (!welcome) throw Error('missing welcome');
  const wire = m.encode(m.mlsMessageEncoder, welcome);
  const joined = await joinWithOwner(
    {
      context,
      welcome: welcome.welcome,
      keyPackage: last.publicPackage,
      privateKeys: last.privatePackage,
    },
    owner.publicPackage.leafNode.signaturePublicKey,
    snapshot,
  );
  expect(m.getGroupMembers(joined)).toHaveLength(10);
  const item = {
    groupId,
    commitId: messageId,
    joinSeq: 1n,
    epoch: 1n,
    packageRef: required(packageRefs.at(-1)),
    welcome: wire,
    devices,
    ownerDevice: required(ids[0]),
    context: snapshot,
  };
  const size = toBinary(
    ReadGroupWelcomesResponseSchema,
    create(ReadGroupWelcomesResponseSchema, { items: [item] }),
  ).length;
  expect(size).toBeLessThan(32 * 1024);
});
