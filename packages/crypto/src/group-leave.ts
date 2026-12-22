import { create } from '@bufbuild/protobuf';
import {
  RequestLeaveRequestSchema,
  type RequestLeaveRequest,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import { hex, leaveBytes } from './protocol';

// Persist the returned request before the first RPC and reuse it on retries.
export async function signLeave(
  fp: Uint8Array,
  groupId: Uint8Array,
  deviceId: Uint8Array,
  joinId: Uint8Array,
  login: CryptoKey,
) {
  const requestId = crypto.getRandomValues(new Uint8Array(16));
  const data = leaveBytes(fp, groupId, deviceId, joinId, requestId);
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', login, data));
  return create(RequestLeaveRequestSchema, { groupId, deviceId, joinId, requestId, signature });
}

// Supply the target and key from the verified roster before the commit.
export async function verifyLeave(
  fp: Uint8Array,
  groupId: Uint8Array,
  deviceId: Uint8Array,
  joinId: Uint8Array,
  loginKey: Uint8Array,
  r: RequestLeaveRequest,
) {
  if (
    hex(r.groupId) !== hex(groupId) ||
    hex(r.deviceId) !== hex(deviceId) ||
    hex(r.joinId) !== hex(joinId) ||
    r.signature.length !== 64 ||
    loginKey.length !== 32 ||
    r.$unknown?.length
  )
    throw Error('invalid leave');
  const data = leaveBytes(fp, groupId, deviceId, joinId, r.requestId);
  const key = await crypto.subtle.importKey('raw', new Uint8Array(loginKey), 'Ed25519', false, [
    'verify',
  ]);
  if (!(await crypto.subtle.verify('Ed25519', key, new Uint8Array(r.signature), data)))
    throw Error('invalid leave signature');
}
