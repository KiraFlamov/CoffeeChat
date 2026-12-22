import { fromJsonString } from '@bufbuild/protobuf';
import {
  DeviceBindingSchema,
  type DeviceBinding,
  type ApprovedDevice,
} from '@coffeechat/proto/coffeechat/v1/auth_pb';
import type {
  PublicKeyPackage,
  PendingWelcome,
} from '@coffeechat/proto/coffeechat/v1/directory_pb';
import * as m from 'ts-mls';
import { bindingBytes, decode, encode, hex, verifyApproval } from './protocol';
import type { Identity } from './vault';

export interface PackageKeys {
  ref: string;
  data: string;
  secret: string;
  expires: number;
}
export interface Chat {
  history?: import('./journal').History;
  peer: string;
  group: string;
  state: string;
  ref: string;
}
export interface Outgoing {
  peer: string;
  request: string;
  prepared?: { chat: Chat; commit: string; welcome: string };
}
export interface DirectData {
  packages: PackageKeys[];
  chats: Chat[];
  outgoing?: Outgoing;
}

export const suite = () => m.getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519');
export const self = (identity: Identity) => fromJsonString(DeviceBindingSchema, identity.binding);
export function read<T>(decoder: m.Decoder<T>, data: Uint8Array) {
  const result = decoder(data, 0);
  if (!result || result[1] !== data.length) throw Error('invalid');
  return result[0];
}
export function matches(credential: m.Credential, key: Uint8Array, b: DeviceBinding) {
  return (
    'identity' in credential &&
    credential.credentialType === m.defaultCredentialTypes.basic &&
    hex(credential.identity) === hex(b.deviceId) &&
    hex(key) === hex(b.mlsKey)
  );
}
function context(
  cipherSuite: m.CiphersuiteImpl,
  me: DeviceBinding,
  peer: DeviceBinding,
): m.MlsContext {
  if (hex(me.deviceId) === hex(peer.deviceId) || hex(me.mlsKey) === hex(peer.mlsKey))
    throw Error('invalid');
  return memberContext(cipherSuite, [me, peer]);
}
export function memberContext(
  cipherSuite: m.CiphersuiteImpl,
  members: DeviceBinding[],
): m.MlsContext {
  return {
    cipherSuite,
    authService: {
      batchSize: members.length,
      async validateCredentialBatch(batches) {
        return batches.every((batch) =>
          batch.every((c) => members.some((b) => matches(c.credential, c.signaturePublicKey, b))),
        )
          ? { kind: 'ok' }
          : { kind: 'error', error: 'Unverified device' };
      },
    },
    clientConfig: {
      keyRetentionConfig: m.defaultKeyRetentionConfig,
      keyPackageEqualityConfig: m.defaultKeyPackageEqualityConfig,
      paddingConfig: m.defaultPaddingConfig,
      lifetimeConfig: { ...m.defaultLifetimeConfig, validateLifetimeOnReceive: true },
    },
  };
}
export async function verifiedPeer(
  device: ApprovedDevice | undefined,
  admin: string,
  fp: Uint8Array,
) {
  const b = device?.binding;
  if (!b || !device) throw Error('invalid');
  await verifyApproval(admin, encode(device.adminSignature), bindingBytes(fp, b));
  return b;
}
export async function fresh(d: Identity, cs: m.CiphersuiteImpl) {
  const me = self(d);
  if (!d.mls.d || d.mls.x !== encode(me.mlsKey)) throw Error('invalid');
  return m.generateKeyPackageWithKey({
    cipherSuite: cs,
    credential: { credentialType: m.defaultCredentialTypes.basic, identity: me.deviceId },
    signatureKeyPair: { signKey: decode(d.mls.d), publicKey: me.mlsKey },
  });
}
export async function generatePackage(d: Identity, cs: m.CiphersuiteImpl): Promise<PackageKeys> {
  const { publicPackage: p, privatePackage: secret } = await fresh(d, cs);
  return {
    ref: encode(await m.makeKeyPackageRef(p, cs.hash)),
    data: encode(m.encode(m.keyPackageEncoder, p)),
    secret: encode(m.encode(m.privateKeyPackageEncoder, secret)),
    expires: Number(p.leafNode.lifetime.notAfter),
  };
}
export function restore(chat: Chat) {
  return read(m.clientStateDecoder, decode(chat.state));
}
function saved(
  state: m.ClientState,
  me: DeviceBinding,
  peer: DeviceBinding,
  groupId: Uint8Array,
  ref: Uint8Array,
  expectedEpoch = 1n,
): Chat {
  const members = m.getGroupMembers(state);
  const own = m.getOwnLeafNode(state);
  if (
    state.groupActiveState.kind !== 'active' ||
    state.groupContext.epoch !== expectedEpoch ||
    state.groupContext.cipherSuite !== 1 ||
    groupId.length !== 16 ||
    hex(state.groupContext.groupId) !== hex(groupId) ||
    members.length !== 2 ||
    !matches(own.credential, own.signaturePublicKey, me) ||
    !members.some((member) => matches(member.credential, member.signaturePublicKey, peer))
  )
    throw Error('invalid');
  return {
    peer: hex(peer.deviceId),
    group: hex(groupId),
    ref: encode(ref),
    state: encode(m.encode(m.clientStateEncoder, state)),
  };
}

export async function initiate(d: Identity, peer: DeviceBinding, p: PublicKeyPackage) {
  const cs = await suite(),
    me = self(d),
    ctx = context(cs, me, peer);
  const kp = read(m.keyPackageDecoder, p.data);
  if (
    !matches(kp.leafNode.credential, kp.leafNode.signaturePublicKey, peer) ||
    kp.leafNode.lifetime.notAfter !== p.expiresUnix ||
    encode(await m.makeKeyPackageRef(kp, cs.hash)) !== encode(p.packageRef)
  )
    throw Error('invalid');
  const groupId = crypto.getRandomValues(new Uint8Array(16));
  const creator = await fresh(d, cs);
  const state = await m.createGroup({
    context: ctx,
    groupId,
    keyPackage: creator.publicPackage,
    privateKeyPackage: creator.privatePackage,
  });
  const add = await m.processKeyPackage({ context: ctx, state, keyPackage: kp });
  const result = await m.createCommit({
    context: ctx,
    state,
    extraProposals: [add],
    ratchetTreeExtension: true,
  });
  if (!result.welcome) throw Error('invalid');
  return {
    chat: saved(result.newState, me, peer, groupId, p.packageRef),
    commit: encode(m.encode(m.mlsMessageEncoder, result.commit)),
    welcome: encode(m.encode(m.mlsMessageEncoder, result.welcome)),
  };
}

export async function accept(
  d: Identity,
  peer: DeviceBinding,
  item: PendingWelcome,
  keys: PackageKeys,
) {
  const message = read(m.mlsMessageDecoder, item.welcome);
  if (
    message.wireformat !== m.wireformats.mls_welcome ||
    message.version !== m.protocolVersions.mls10 ||
    message.welcome.secrets.length !== 1 ||
    keys.ref !== encode(item.packageRef) ||
    keys.ref !== encode(message.welcome.secrets[0]?.newMember ?? new Uint8Array())
  )
    throw Error('invalid');
  const me = self(d),
    cs = await suite();
  const state = await m.joinGroup({
    context: context(cs, me, peer),
    welcome: message.welcome,
    keyPackage: read(m.keyPackageDecoder, decode(keys.data)),
    privateKeys: read(m.privateKeyPackageDecoder, decode(keys.secret)),
  });
  return saved(state, me, peer, item.groupId, item.packageRef);
}

// Участники были проверены при создании/приёме Welcome. Для этой эпохи
// повторно берём ключ собеседника из сохранённого дерева, не из конверта.
export async function messaging(d: Identity, chat: Chat) {
  const state = restore(chat);
  const me = self(d);
  const other = m
    .getGroupMembers(state)
    .find((n) => 'identity' in n.credential && hex(n.credential.identity) === chat.peer);
  if (
    !other ||
    !('identity' in other.credential) ||
    !matches(m.getOwnLeafNode(state).credential, m.getOwnLeafNode(state).signaturePublicKey, me) ||
    hex(state.groupContext.groupId) !== chat.group ||
    state.groupContext.epoch < 1n ||
    m.getGroupMembers(state).length !== 2
  )
    throw Error('invalid');
  const peer = { ...me, deviceId: other.credential.identity, mlsKey: other.signaturePublicKey };
  const ctx = context(await suite(), me, peer);
  function advance(next: m.ClientState) {
    chat.state = encode(m.encode(m.clientStateEncoder, next));
  }
  return {
    epoch: state.groupContext.epoch,
    async rotate(id: Uint8Array) {
      const result = await m.createCommit({
        context: ctx,
        state,
        authenticatedData: id,
        wireAsPublicMessage: false,
      });
      // Keep the handshake ratchet advanced even if the other member wins.
      advance(result.newStateOnReject);
      return {
        data: m.encode(m.mlsMessageEncoder, result.commit),
        next: encode(m.encode(m.clientStateEncoder, result.newState)),
      };
    },
    async applyRotation(data: Uint8Array, id: Uint8Array) {
      const message = read(m.mlsMessageDecoder, data);
      if (
        message.version !== m.protocolVersions.mls10 ||
        message.wireformat !== m.wireformats.mls_private_message ||
        message.privateMessage.epoch !== state.groupContext.epoch ||
        hex(message.privateMessage.groupId) !== chat.group ||
        message.privateMessage.contentType !== m.contentTypes.commit
      )
        throw Error('invalid');
      const result = await m.processMessage({
        context: ctx,
        state,
        message,
        callback: (event) =>
          event.kind === 'commit' && !event.proposals.length ? 'accept' : 'reject',
      });
      if (
        result.kind !== 'newState' ||
        result.actionTaken !== 'accept' ||
        result.senderLeafIndex === undefined ||
        hex(result.aad) !== hex(id)
      )
        throw Error('invalid');
      const leaf = m.getLeafNodeAt(state, result.senderLeafIndex);
      if (!matches(leaf.credential, leaf.signaturePublicKey, peer)) throw Error('invalid');
      chat.state = saved(
        result.newState,
        me,
        peer,
        state.groupContext.groupId,
        decode(chat.ref),
        state.groupContext.epoch + 1n,
      ).state;
    },
    async seal(message: Uint8Array, id: Uint8Array) {
      const result = await m.createApplicationMessage({
        context: ctx,
        state,
        message,
        authenticatedData: id,
      });
      const data = m.encode(m.mlsMessageEncoder, result.message);
      advance(result.newState);
      return data;
    },
    async open(data: Uint8Array, id: Uint8Array, event?: Uint8Array) {
      const message = read(m.mlsMessageDecoder, data);
      if (
        message.version !== m.protocolVersions.mls10 ||
        message.wireformat !== m.wireformats.mls_private_message ||
        message.privateMessage.epoch !== state.groupContext.epoch ||
        hex(message.privateMessage.groupId) !== chat.group ||
        message.privateMessage.contentType !== m.contentTypes.application
      )
        throw Error('invalid');
      const result = await m.processMessage({ context: ctx, state, message });
      if (
        result.kind !== 'applicationMessage' ||
        (hex(result.aad) !== hex(id) && (!event || hex(result.aad) !== hex(event)))
      )
        throw Error('invalid');
      const leaf = m.getLeafNodeAt(state, result.senderLeafIndex);
      if (!matches(leaf.credential, leaf.signaturePublicKey, peer)) throw Error('invalid');
      advance(result.newState);
      return { bytes: result.message, version: result.aad.length === 16 ? 1 : 2 };
    },
  };
}
