import { create, equals, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ApprovedDeviceSchema } from '@coffeechat/proto/coffeechat/v1/auth_pb';
import type { DirectoryService } from '@coffeechat/proto/coffeechat/v1/directory_pb';
import {
  GroupAction,
  GroupChangeSchema,
  GroupCommitContextSchema,
  CommitGroupRequestSchema,
  type GroupService,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import {
  EntryKind,
  EnvelopeSchema,
  type JournalService,
} from '@coffeechat/proto/coffeechat/v1/journal_pb';
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import * as m from 'ts-mls';
import { fresh, matches, memberContext, read, self, suite, verifiedPeer } from './direct';
import { groupSnapshot } from './group-welcome';
import { checkRoster, room, type Room, type Options } from './groups';
import { decode, encode, hex, id } from './protocol';
import type { Identity } from './vault';

export interface Creation {
  claims: { peer: string; request: string }[];
  prepared?: { request: string; candidate: Room };
}
type Rpc = Pick<Client<typeof DirectoryService>, 'claimKeyPackage'> &
  Pick<Client<typeof GroupService>, 'commitGroup'> &
  Pick<Client<typeof JournalService>, 'readJournal'>;
const randomId = () => crypto.getRandomValues(new Uint8Array(16));

async function prepare(
  d: Identity,
  pending: Creation,
  rpc: Rpc,
  admin: string,
  fp: Uint8Array,
  options: Options,
  save: () => Promise<void>,
) {
  const cs = await suite(),
    me = self(d);
  if (!d.approval) throw Error('locked');
  const owner = create(ApprovedDeviceSchema, { binding: me, adminSignature: decode(d.approval) });
  await verifiedPeer(owner, admin, fp);
  const roster = [{ device: owner, b: me }];
  const additions = [],
    packages = [],
    packageRefs = [];
  for (const claim of pending.claims) {
    const reserve = () =>
      rpc.claimKeyPackage(
        { recipientId: id(claim.peer), requestId: decode(claim.request) },
        options(),
      );
    let response = await reserve();
    if (response.keyPackage && response.keyPackage.expiresUnix <= Date.now() / 1000) {
      claim.request = encode(randomId());
      await save();
      response = await reserve();
    }
    const { device, keyPackage: p } = response;
    const b = await verifiedPeer(device, admin, fp);
    if (!p || !device || hex(b.deviceId) !== claim.peer || p.expiresUnix <= Date.now() / 1000)
      throw Error('invalid claim');
    const kp = read(m.keyPackageDecoder, p.data);
    if (
      !matches(kp.leafNode.credential, kp.leafNode.signaturePublicKey, b) ||
      kp.leafNode.lifetime.notAfter !== p.expiresUnix ||
      encode(await m.makeKeyPackageRef(kp, cs.hash)) !== encode(p.packageRef)
    )
      throw Error('invalid package');
    additions.push(device);
    roster.push({ device, b });
    packages.push(kp);
    packageRefs.push(p.packageRef);
  }
  roster.sort((a, b) => {
    const left = hex(a.b.deviceId),
      right = hex(b.b.deviceId);
    return left === right ? 0 : left < right ? -1 : 1;
  });
  const members = roster.map((r) => r.b),
    devices = roster.map((r) => r.device);
  checkRoster(members);
  const context = memberContext(cs, members);
  const creator = await fresh(d, cs),
    groupId = randomId(),
    messageId = randomId();
  const state = await m.createGroup({
    context,
    groupId,
    keyPackage: creator.publicPackage,
    privateKeyPackage: creator.privatePackage,
  });
  const joinIdsAfter = members.map(() => messageId);
  const change = toBinary(
    GroupChangeSchema,
    create(GroupChangeSchema, {
      action: GroupAction.CREATE,
      ownerAfter: me.deviceId,
      membersAfter: members.map((b) => b.deviceId),
      joinIdsAfter,
      packageRefs,
    }),
  );
  const snapshot = toBinary(
    GroupCommitContextSchema,
    create(GroupCommitContextSchema, { messageId, change, additions }),
  );
  const result = await m.createCommit({
    context,
    state,
    authenticatedData: snapshot,
    groupInfoExtensions: [groupSnapshot(snapshot)],
    ratchetTreeExtension: true,
    extraProposals: await Promise.all(
      packages.map((keyPackage) => m.processKeyPackage({ context, state, keyPackage })),
    ),
  });
  if (!result.welcome) throw Error('missing welcome');
  const request = create(CommitGroupRequestSchema, {
    context: snapshot,
    claimIds: pending.claims.map((c) => decode(c.request)),
    welcome: m.encode(m.mlsMessageEncoder, result.welcome),
    envelope: {
      groupId,
      messageId,
      senderDevice: me.deviceId,
      kind: EntryKind.COMMIT,
      epoch: 0n,
      mlsMessage: m.encode(m.mlsMessageEncoder, result.commit),
    },
  });
  const candidate = room(
    result.newState,
    me,
    devices,
    { groupId, commitId: messageId, ownerDevice: me.deviceId, epoch: 1n, joinSeq: 0n },
    joinIdsAfter,
  );
  return { request: encode(toBinary(CommitGroupRequestSchema, request)), candidate };
}

export async function createRoom(
  d: Identity,
  peers: string[],
  rpc: Rpc,
  admin: string,
  fp: Uint8Array,
  options: Options,
  save: () => Promise<void>,
) {
  const sorted = [...peers].sort();
  if (
    !sorted.length ||
    sorted.length > 9 ||
    new Set(sorted).size !== sorted.length ||
    sorted.includes(hex(self(d).deviceId))
  )
    throw Error('invalid recipients');
  sorted.forEach(id);
  if (!d.creating) {
    d.creating = { claims: sorted.map((peer) => ({ peer, request: encode(randomId()) })) };
    await save();
  }
  const pending = d.creating;
  if (pending.claims.map((c) => c.peer).join() !== sorted.join()) {
    if (pending.prepared) throw Error('creation pending');
    // До подготовки CommitGroup группа точно не опубликована.
    pending.claims = sorted.map(
      (peer) =>
        pending.claims.find((c) => c.peer === peer) ?? { peer, request: encode(randomId()) },
    );
    await save();
  }
  if (!pending.prepared) {
    pending.prepared = await prepare(d, pending, rpc, admin, fp, options, save);
    await save();
  }
  const { candidate, request } = pending.prepared;
  const payload = fromBinary(CommitGroupRequestSchema, decode(request));
  const envelope = payload.envelope;
  if (!envelope) throw Error('missing commit');
  try {
    const { ack, epochAfter } = await rpc.commitGroup(payload, options());
    if (
      epochAfter !== 1n ||
      ack?.seq !== 1n ||
      hex(ack.groupId) !== candidate.group ||
      hex(ack.messageId) !== candidate.joinId
    )
      throw Error('invalid ack');
  } catch (e) {
    if (
      e instanceof ConnectError &&
      [Code.FailedPrecondition, Code.InvalidArgument].includes(e.code)
    ) {
      delete d.creating;
      await save();
    }
    throw e;
  }
  const { entries } = await rpc.readJournal(
    { groupId: envelope.groupId, joinId: envelope.messageId, afterSeq: 0n, limit: 1 },
    options(),
  );
  const first = entries[0];
  if (first?.seq !== 1n || !first.envelope || !equals(EnvelopeSchema, first.envelope, envelope))
    throw Error('unconfirmed commit');
  candidate.cursor = '1';
  (d.groups ??= []).push(candidate);
  delete d.creating;
  await save();
  return candidate.group;
}
