import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ApprovedDeviceSchema, type ApprovedDevice } from '@coffeechat/proto/coffeechat/v1/auth_pb';
import {
  GroupAction as A,
  GroupChangeSchema,
  GroupCommitContextSchema,
  CommitGroupRequestSchema,
  type RequestLeaveRequest,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import { EntryKind, type Envelope } from '@coffeechat/proto/coffeechat/v1/journal_pb';
import * as m from 'ts-mls';
import { matches, memberContext, read, self, suite, verifiedPeer } from './direct';
import { checkRoster, room, type Room } from './groups';
import { decode, encode, hex, id } from './protocol';
import { verifyLeave } from './group-leave';
import { groupSnapshot } from './group-welcome';
import type { Identity } from './vault';

export const random = () => crypto.getRandomValues(new Uint8Array(16));
export const stateOf = (r: Room) => read(m.clientStateDecoder, decode(r.state));
export const savedState = (s: m.ClientState) => encode(m.encode(m.clientStateEncoder, s));
export const audience = (r: Room) => r.members.map((v) => v.device + ':' + v.joinId);
const approval = (v: Room['members'][number]) =>
  fromBinary(ApprovedDeviceSchema, decode(v.approval));
export function binding(v: Room['members'][number]) {
  const b = approval(v).binding;
  if (!b || hex(b.deviceId) !== v.device) throw Error('binding');
  return b;
}
export function sender(r: Room, s: m.ClientState, index: number | undefined, author: string) {
  const member = r.members.find((v) => v.device === author);
  if (!member || index === undefined) throw Error('sender');
  const leaf = m.getLeafNodeAt(s, index);
  if (!matches(leaf.credential, leaf.signaturePublicKey, binding(member))) throw Error('sender');
}
export interface Security {
  fp: Uint8Array;
  admin: string;
}
export interface Change {
  kind: 'add' | 'remove' | 'transfer' | 'rotate';
  target: string;
}
export interface Added {
  device: ApprovedDevice;
  data: Uint8Array;
  ref: Uint8Array;
  claim: Uint8Array;
}
const actions = { add: A.ADD, remove: A.REMOVE, transfer: A.TRANSFER, rotate: A.ROTATE };

async function plan(
  r: Room,
  actor: string,
  action: A,
  target: string,
  msg: Uint8Array,
  security: Security,
  addition?: ApprovedDevice,
  leave?: RequestLeaveRequest,
) {
  const members = [...r.members];
  let owner = r.owner;
  const v = members.find((v) => v.device === target);
  if (
    !members.some((v) => v.device === actor) ||
    !Object.values(actions).some((a) => a === action) ||
    (action !== A.ROTATE && !leave && actor !== owner) ||
    (action !== A.REMOVE && leave) ||
    (action === A.ADD) !== !!addition
  )
    throw Error('role');
  if (action === A.ADD && addition) {
    const b = await verifiedPeer(addition, security.admin, security.fp);
    members.push({
      device: hex(b.deviceId),
      joinId: hex(msg),
      approval: encode(toBinary(ApprovedDeviceSchema, addition)),
    });
    members.sort((a, b) => (a.device === b.device ? 0 : a.device < b.device ? -1 : 1));
    checkRoster(members.map(binding));
  } else if (action === A.REMOVE || action === A.TRANSFER) {
    if (!v || target === owner || target === actor) throw Error('target');
    if (action === A.TRANSFER) owner = target;
    else {
      if (leave)
        await verifyLeave(
          security.fp,
          id(r.group),
          id(target),
          id(v.joinId),
          binding(v).loginKey,
          leave,
        );
      members.splice(members.indexOf(v), 1);
    }
  }
  return { members, owner };
}
type Plan = Awaited<ReturnType<typeof plan>>;
function candidate(r: Room, p: Plan, state: m.ClientState, d: Identity) {
  const checked = room(
    state,
    self(d),
    p.members.map(approval),
    {
      groupId: id(r.group),
      commitId: id(r.joinId),
      ownerDevice: id(p.owner),
      epoch: BigInt(r.epoch) + 1n,
      joinSeq: BigInt(r.joinSeq),
    },
    p.members.map((v) => id(v.joinId)),
  );
  return { ...p, state: checked.state, epoch: checked.epoch };
}
function proposed(p: Plan, action: A, target: string, refs: Uint8Array[]) {
  return toBinary(
    GroupChangeSchema,
    create(GroupChangeSchema, {
      action,
      ownerAfter: id(p.owner),
      membersAfter: p.members.map((v) => id(v.device)),
      joinIdsAfter: p.members.map((v) => id(v.joinId)),
      targetDevice: target ? id(target) : new Uint8Array(),
      packageRefs: refs,
    }),
  );
}
export async function prepareChange(
  d: Identity,
  r: Room,
  security: Security,
  change: Change,
  added?: Added,
  leave?: RequestLeaveRequest,
) {
  const actor = hex(self(d).deviceId),
    action = actions[change.kind],
    messageId = random();
  const target = action === A.REMOVE || action === A.TRANSFER ? change.target : '';
  const p = await plan(r, actor, action, target, messageId, security, added?.device, leave);
  const cs = await suite(),
    state = stateOf(r);
  const context = memberContext(cs, p.members.map(binding));
  const extraProposals: m.Proposal[] = [];
  if (added) {
    const kp = read(m.keyPackageDecoder, added.data),
      b = added.device.binding;
    if (
      !b ||
      hex(b.deviceId) !== change.target ||
      !matches(kp.leafNode.credential, kp.leafNode.signaturePublicKey, b) ||
      hex(await m.makeKeyPackageRef(kp, cs.hash)) !== hex(added.ref)
    )
      throw Error('package');
    extraProposals.push(await m.processKeyPackage({ state, context, keyPackage: kp }));
  }
  if (action === A.REMOVE) {
    const removed =
      state.ratchetTree.findIndex(
        (n) =>
          n &&
          'leaf' in n &&
          'identity' in n.leaf.credential &&
          hex(n.leaf.credential.identity) === target,
      ) / 2;
    if (removed < 0) throw Error('missing');
    extraProposals.push({ proposalType: m.defaultProposalTypes.remove, remove: { removed } });
  }
  const snapshot = toBinary(
    GroupCommitContextSchema,
    create(GroupCommitContextSchema, {
      messageId,
      change: proposed(p, action, target, added ? [added.ref] : []),
      additions: added ? [added.device] : [],
      leave,
    }),
  );
  const result = await m.createCommit({
    state,
    context,
    extraProposals,
    wireAsPublicMessage: false,
    ratchetTreeExtension: !!added,
    authenticatedData: snapshot,
    groupInfoExtensions: added ? [groupSnapshot(snapshot)] : [],
  });
  if (!!result.welcome !== !!added) throw Error('welcome');
  const request = create(CommitGroupRequestSchema, {
    context: snapshot,
    claimIds: added ? [added.claim] : [],
    welcome: result.welcome ? m.encode(m.mlsMessageEncoder, result.welcome) : new Uint8Array(),
    envelope: {
      groupId: id(r.group),
      messageId,
      senderDevice: id(actor),
      epoch: BigInt(r.epoch),
      kind: EntryKind.COMMIT,
      mlsMessage: m.encode(m.mlsMessageEncoder, result.commit),
    },
  });
  const next = candidate(r, p, result.newState, d);
  r.state = savedState(result.newStateOnReject);
  return { request: encode(toBinary(CommitGroupRequestSchema, request)), next, change };
}
export async function applyChange(d: Identity, r: Room, security: Security, e: Envelope) {
  const state = stateOf(r),
    actor = hex(e.senderDevice);
  const message = read(m.mlsMessageDecoder, e.mlsMessage);
  if (
    message.version !== m.protocolVersions.mls10 ||
    message.wireformat !== m.wireformats.mls_private_message ||
    message.privateMessage.contentType !== m.contentTypes.commit
  )
    throw Error('commit');
  const bytes = message.privateMessage.authenticatedData;
  const c = fromBinary(GroupCommitContextSchema, bytes),
    x = fromBinary(GroupChangeSchema, c.change);
  if (hex(c.messageId) !== hex(e.messageId) || c.additions.length > 1 || c.$unknown?.length)
    throw Error('context');
  const target = hex(x.targetDevice);
  const p = await plan(r, actor, x.action, target, e.messageId, security, c.additions[0], c.leave);
  if (
    (x.action !== A.TRANSFER && x.action !== A.REMOVE && target) ||
    x.packageRefs.length !== c.additions.length ||
    hex(proposed(p, x.action, target, x.packageRefs)) !== hex(c.change)
  )
    throw Error('change');
  const cs = await suite();
  const context = memberContext(cs, p.members.map(binding));
  const proposals: m.Proposal[] = [];
  const result = await m.processMessage({
    state,
    context,
    message,
    callback: (event) => {
      if (event.kind !== 'commit' || event.senderLeafIndex === undefined) return 'reject';
      proposals.push(...event.proposals.map((v) => v.proposal));
      return 'accept';
    },
  });
  if (
    result.kind !== 'newState' ||
    result.actionTaken !== 'accept' ||
    hex(result.aad) !== hex(bytes)
  )
    throw Error('commit');
  sender(r, state, result.senderLeafIndex, actor);
  const proposal = proposals[0];
  if (x.action === A.ADD) {
    const ref = x.packageRefs[0];
    if (
      proposals.length !== 1 ||
      !proposal ||
      !('add' in proposal) ||
      !ref ||
      hex(await m.makeKeyPackageRef(proposal.add.keyPackage, cs.hash)) !== hex(ref)
    )
      throw Error('add');
  } else if (x.action === A.REMOVE) {
    if (proposals.length !== 1 || !proposal || !('remove' in proposal)) throw Error('remove');
    sender(r, state, proposal.remove.removed, target);
  } else if (proposals.length) throw Error('unexpected proposal');
  return candidate(r, p, result.newState, d);
}
