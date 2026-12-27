import { create, toBinary, toJsonString } from '@bufbuild/protobuf';
import { ApprovedDeviceSchema, DeviceBindingSchema } from '@coffeechat/proto/coffeechat/v1/auth_pb';
import { ClaimKeyPackageResponseSchema } from '@coffeechat/proto/coffeechat/v1/directory_pb';
import {
  CommitGroupRequestSchema,
  CommitGroupResponseSchema,
  GroupWelcomeSchema,
  GroupAction,
  GroupChangeSchema,
  GroupCommitContextSchema,
  ReadGroupWelcomesResponseSchema,
  AckGroupWelcomeResponseSchema,
  type CommitGroupRequest,
} from '@coffeechat/proto/coffeechat/v1/group_pb';
import { ReadJournalResponseSchema } from '@coffeechat/proto/coffeechat/v1/journal_pb';
import { it, expect, vi } from 'vitest';
import { createRouterTransport } from '@connectrpc/connect';
import { fresh, generatePackage, read, suite, self, memberContext } from './direct';
import * as m from 'ts-mls';
import { groupSnapshot } from './group-welcome';
import { clientStateDecoder } from 'ts-mls';
import { bindingBytes, decode, encode, hex } from './protocol';
import { createRoom } from './group-create';
import { inbox, groupList } from './groups';
import type { Identity } from './vault';

const options = () => ({ headers: { Authorization: 'test' } });
const fp = new Uint8Array(32);
const keyPair = async () =>
  (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;

async function fixture() {
  const signer = await keyPair();
  const admin = encode(new Uint8Array(await crypto.subtle.exportKey('raw', signer.publicKey)));
  async function device(n: number) {
    const mls = await crypto.subtle.exportKey('jwk', (await keyPair()).privateKey);
    const id = new Uint8Array(16).fill(n);
    const binding = create(DeviceBindingSchema, {
      deviceId: id,
      userId: id,
      enrollmentId: id,
      inviteId: id,
      loginKey: new Uint8Array(32).fill(n),
      mlsKey: decode(mls.x ?? ''),
    });
    const adminSignature = new Uint8Array(
      await crypto.subtle.sign('Ed25519', signer.privateKey, bindingBytes(fp, binding)),
    );
    const identity: Identity = {
      binding: toJsonString(DeviceBindingSchema, binding),
      approval: encode(adminSignature),
      mls,
      login: {},
      proof: '',
      statusToken: '',
      challengeUntil: 0,
    };
    const keys = await generatePackage(identity, await suite());
    identity.direct = { packages: [keys], chats: [] };
    const approved = create(ApprovedDeviceSchema, { binding, adminSignature });
    return {
      identity,
      approved,
      id,
      keys,
      claim: create(ClaimKeyPackageResponseSchema, {
        device: approved,
        keyPackage: {
          data: decode(keys.data),
          packageRef: decode(keys.ref),
          expiresUnix: BigInt(keys.expires),
        },
      }),
    };
  }
  const [bob, owner, carol] = await Promise.all([device(1), device(2), device(3)]);
  return { bob, owner, carol, admin };
}

it('создаёт группу после сверки журнала, принимает офлайн и повторяет только ACK', async () => {
  const { bob, owner, carol, admin } = await fixture();
  const peers = [hex(carol.id), hex(bob.id)];
  let durable = structuredClone(owner.identity);
  let request: CommitGroupRequest | undefined;
  let mismatch = true;
  const rpc: Parameters<typeof createRoom>[2] = {
    async claimKeyPackage({ recipientId }) {
      return recipientId?.[0] === 1 ? bob.claim : carol.claim;
    },
    async commitGroup(input) {
      const current = create(CommitGroupRequestSchema, input);
      expect(durable.creating?.prepared?.request).toBe(
        encode(toBinary(CommitGroupRequestSchema, current)),
      );
      if (!request) {
        request = current;
        throw Error('timeout');
      }
      expect(current).toEqual(request);
      const e = current.envelope;
      if (!e) throw Error('missing');
      return create(CommitGroupResponseSchema, {
        epochAfter: 1n,
        ack: { seq: 1n, groupId: e.groupId, messageId: e.messageId },
      });
    },
    async readJournal({ joinId, afterSeq }) {
      expect(joinId).toEqual(request?.envelope?.messageId);
      expect(afterSeq).toBe(0n);
      return create(ReadJournalResponseSchema, {
        entries: [{ seq: 1n, envelope: mismatch ? {} : request?.envelope }],
      });
    },
  };
  const retry = () => {
    const local = structuredClone(durable);
    return createRoom(local, peers, rpc, admin, fp, options, async () => {
      durable = structuredClone(local);
    });
  };
  await expect(retry()).rejects.toThrow('timeout');
  await expect(retry()).rejects.toThrow('unconfirmed');
  expect(groupList(durable)).toEqual([]);
  mismatch = false;
  const group = await retry();
  expect(durable.creating).toBeUndefined();
  expect(durable.groups?.[0]).toMatchObject({ group, cursor: '1', joinSeq: '0' });
  const payload = request as CommitGroupRequest | undefined;
  if (!payload?.envelope) throw Error('missing');
  const item = create(GroupWelcomeSchema, {
    groupId: payload.envelope.groupId,
    commitId: payload.envelope.messageId,
    ownerDevice: owner.id,
    epoch: 1n,
    joinSeq: 1n,
    packageRef: decode(bob.keys.ref),
    welcome: payload.welcome,
    context: payload.context,
    devices: [bob.approved, owner.approved, carol.approved],
  });
  let saved = structuredClone(bob.identity);
  let fail = true;
  const ack = vi.fn(async () => {
    if (fail) throw Error('lost');
    return create(AckGroupWelcomeResponseSchema);
  });
  const process = (local: Identity, save: () => Promise<void>, invalid = false) =>
    inbox(
      local,
      {
        async readGroupWelcomes({ pageToken }) {
          if (invalid && !pageToken?.length)
            return create(ReadGroupWelcomesResponseSchema, {
              items: [
                { ...item, ownerDevice: carol.id },
                { ...item, epoch: 2n },
                {
                  ...item,
                  devices: [
                    bob.approved,
                    owner.approved,
                    { ...carol.approved, adminSignature: new Uint8Array(64) },
                  ],
                },
              ],
              nextPageToken: new Uint8Array([9]),
            });
          if (invalid) expect(pageToken).toEqual(new Uint8Array([9]));
          return create(ReadGroupWelcomesResponseSchema, { items: [item] });
        },
        ackGroupWelcome: ack,
      },
      admin,
      fp,
      options,
      save,
    );
  const local = structuredClone(saved);
  await expect(
    process(local, async () => {
      throw Error('storage');
    }),
  ).rejects.toThrow('storage');
  expect(ack).not.toHaveBeenCalled();
  expect(local.direct?.packages).toHaveLength(1);
  const save = vi.fn(async () => {
    saved = structuredClone(local);
  });
  expect(await process(local, save, true)).toBe(true);
  expect(save).toHaveBeenCalledOnce();
  expect(ack).toHaveBeenCalledOnce();
  expect(save.mock.invocationCallOrder[0]).toBeLessThan(ack.mock.invocationCallOrder[0] ?? 0);
  expect(saved.direct?.packages).toEqual([]);
  expect(groupList(saved)).toEqual(groupList(durable));
  expect(saved.groups?.[0]).toMatchObject({ joinSeq: '1', cursor: '1', owner: hex(owner.id) });
  const auth = (d: Identity) =>
    read(clientStateDecoder, decode(d.groups?.[0]?.state ?? '')).keySchedule.epochAuthenticator;
  expect(auth(saved)).toEqual(auth(durable));
  fail = false;
  expect(await process(structuredClone(saved), save)).toBe(false);
  expect(save).toHaveBeenCalledOnce();
  expect(ack).toHaveBeenCalledTimes(2);
  expect(ack).toHaveBeenLastCalledWith(
    { groupId: item.groupId, commitId: item.commitId },
    options(),
  );
  item.joinSeq = 2n;
  expect(await process(saved, save)).toBe(true);
  expect(ack).toHaveBeenCalledTimes(2);

  // Deliver an actual encrypted post without fetching the roster or a second journal page.
  const senderRoom = current(durable, group),
    recipientRoom = current(saved, group);
  enqueueRoom(durable, senderRoom, { kind: 'text', text: 'one poll' });
  const draft = work(senderRoom).queue[0];
  if (!draft) throw Error('missing draft');
  await seal(durable, senderRoom, draft);
  if (!draft.frame) throw Error('missing frame');
  const envelope = fromBinary(EnvelopeSchema, decode(draft.frame));
  work(recipientRoom).blocked = [];
  const poll = vi.fn(() => ({
    lastSeqs: [2n],
    deltas: [{ epoch: 1n, ownerDevice: owner.id, page: { entries: [{ seq: 2n, envelope }] } }],
  }));
  const transport = createRouterTransport((router) => {
    router.service(JournalService, { checkJournals: poll });
  });
  const pages = await pollRooms([recipientRoom], transport, options);
  const snapshot = pages?.get(group);
  if (!snapshot) throw Error('missing delta');
  const persist = vi.fn(async () => {});
  await syncRoom(
    saved,
    recipientRoom,
    { admin, fp },
    transport,
    options,
    persist,
    undefined,
    snapshot,
  );
  expect(poll).toHaveBeenCalledOnce();
  expect(persist).toHaveBeenCalledOnce();
  expect(work(recipientRoom).feed.posts.map((p) => p.text)).toEqual(['one poll']);
  // Reusing a stale snapshot requires a fresh GetGroupState (unavailable on this transport).
  await expect(
    syncRoom(saved, recipientRoom, { admin, fp }, transport, options, persist, undefined, snapshot),
  ).rejects.toThrow();
  expect(work(recipientRoom).feed.posts).toHaveLength(1);

  // The same persisted frame must survive a retry against a legacy server.
  for (const mode of ['inline', 'legacy', 'mismatch', 'wrong-frame', 'storage']) {
    const identity = structuredClone(durable);
    const room = current(identity, group);
    work(room).blocked = [];
    const page = { entries: [{ seq: 2n, envelope }] };
    const readJournal = vi.fn(() => page);
    let retry = false;
    const rpc = createRouterTransport((router) => {
      router.service(JournalService, {
        checkJournals: () => ({
          lastSeqs: [1n],
          deltas: [{ epoch: 1n, ownerDevice: owner.id, page: {} }],
        }),
        sendMessage: ({ progress }) => {
          if (!progress) throw Error('missing progress');
          expect(progress.afterSeq).toBe(1n);
          expect(hex(progress.joinId)).toBe(room.joinId);
          return {
            ack: {
              groupId: envelope.groupId,
              messageId: envelope.messageId,
              seq: mode === 'mismatch' ? 3n : 2n,
            },
            ...(mode === 'legacy' || retry
              ? {}
              : {
                  page:
                    mode === 'wrong-frame'
                      ? {
                          entries: [
                            { seq: 2n, envelope: { ...envelope, mlsMessage: new Uint8Array() } },
                          ],
                        }
                      : page,
                }),
          };
        },
        readJournal,
      });
    });
    const delta = (await pollRooms([room], rpc, options))?.get(group);
    const write = vi.fn(async () => {
      if (mode === 'storage' && !retry) throw Error('storage');
    });
    const result = syncRoom(identity, room, { admin, fp }, rpc, options, write, undefined, delta);
    if (mode === 'storage') {
      await expect(result).rejects.toThrow('storage');
      retry = true;
      const restored = structuredClone(durable);
      const previous = current(restored, group);
      work(previous).blocked = [];
      expect(work(previous).queue[0]?.frame).toBe(draft.frame);
      await syncRoom(restored, previous, { admin, fp }, rpc, options, write, undefined, delta);
      expect(readJournal).toHaveBeenCalledOnce();
      expect(work(previous).queue).toEqual([]);
      expect(work(previous).feed.posts.map((p) => p.text)).toEqual(['one poll']);
      continue;
    }
    await result;
    expect(readJournal).toHaveBeenCalledTimes(mode === 'inline' ? 0 : 1);
    expect(write).toHaveBeenCalledOnce();
    expect(room.cursor).toBe('2');
    expect(work(room).queue).toEqual([]);
    expect(work(room).feed.posts.map((p) => p.text)).toEqual(['one poll']);
  }
});

it('принимает Add со своим join_id и начинает чтение с номера вступления', async () => {
  const { bob, owner, carol, admin } = await fixture();
  const cipherSuite = await suite();
  const all = [bob, owner, carol];
  const context = memberContext(
    cipherSuite,
    all.map((d) => self(d.identity)),
  );
  const groupId = new Uint8Array(16).fill(7);
  const keys = await fresh(owner.identity, cipherSuite);
  const initial = await m.createGroup({
    context,
    groupId,
    keyPackage: keys.publicPackage,
    privateKeyPackage: keys.privatePackage,
  });
  const add = (state: m.ClientState, data: string) =>
    m.processKeyPackage({ context, state, keyPackage: read(m.keyPackageDecoder, decode(data)) });
  const { newState: state } = await m.createCommit({
    context,
    state: initial,
    extraProposals: [await add(initial, carol.keys.data)],
  });
  const messageId = new Uint8Array(16).fill(9),
    earlier = new Uint8Array(16).fill(8);
  const packageRef = decode(bob.keys.ref);
  const change = toBinary(
    GroupChangeSchema,
    create(GroupChangeSchema, {
      action: GroupAction.ADD,
      ownerAfter: owner.id,
      membersAfter: all.map((d) => d.id),
      joinIdsAfter: [messageId, earlier, earlier],
      packageRefs: [packageRef],
    }),
  );
  const snapshot = toBinary(
    GroupCommitContextSchema,
    create(GroupCommitContextSchema, { messageId, change, additions: [bob.approved] }),
  );
  const { welcome, newState } = await m.createCommit({
    state,
    context,
    extraProposals: [await add(state, bob.keys.data)],
    authenticatedData: snapshot,
    groupInfoExtensions: [groupSnapshot(snapshot)],
    ratchetTreeExtension: true,
  });
  if (!welcome) throw Error('missing');
  const item = create(GroupWelcomeSchema, {
    groupId,
    commitId: messageId,
    ownerDevice: owner.id,
    epoch: 2n,
    joinSeq: 19n,
    packageRef,
    welcome: m.encode(m.mlsMessageEncoder, welcome),
    context: snapshot,
    devices: all.map((d) => d.approved),
  });
  const ack = vi.fn(async () => create(AckGroupWelcomeResponseSchema));
  const warning = await inbox(
    bob.identity,
    {
      async readGroupWelcomes() {
        return create(ReadGroupWelcomesResponseSchema, { items: [item] });
      },
      ackGroupWelcome: ack,
    },
    admin,
    fp,
    options,
    async () => {},
  );
  expect(warning).toBe(false);
  expect(ack).toHaveBeenCalledOnce();
  const joined = bob.identity.groups?.[0];
  expect(joined).toMatchObject({ joinId: hex(messageId), cursor: '19', joinSeq: '19', epoch: '2' });
  expect(
    read(clientStateDecoder, decode(joined?.state ?? '')).keySchedule.epochAuthenticator,
  ).toEqual(newState.keySchedule.epochAuthenticator);
});
import { fromBinary } from '@bufbuild/protobuf';
import {
  JournalEntrySchema,
  JournalService,
  EnvelopeSchema,
  type JournalEntry,
} from '@coffeechat/proto/coffeechat/v1/journal_pb';
import {
  current,
  work,
  enqueueRoom,
  receiveRoom,
  seal,
  views,
  decide,
  pollRooms,
  syncRoom,
} from './room-sync';
import { prepareChange, stateOf, audience, random } from './transition';

async function schedule(seed: number, steps: number, trace: string[]) {
  let rng = seed;
  function pick(n: number) {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return rng % n;
  }
  const { bob, owner, carol, admin } = await fixture();
  const security = { admin, fp };
  type User = typeof bob;
  let lead = owner,
    peer = bob;
  const log: JournalEntry[] = [];
  let active = [owner, bob];
  let request: CommitGroupRequest | undefined;
  const group = await createRoom(
    owner.identity,
    [hex(bob.id)],
    {
      async claimKeyPackage() {
        return bob.claim;
      },
      async commitGroup(input) {
        request = create(CommitGroupRequestSchema, input);
        const e = request.envelope;
        if (!e) throw Error('missing');
        return create(CommitGroupResponseSchema, {
          epochAfter: 1n,
          ack: { groupId: e.groupId, messageId: e.messageId, seq: 1n },
        });
      },
      async readJournal() {
        return create(ReadJournalResponseSchema, {
          entries: [{ seq: 1n, envelope: request?.envelope }],
        });
      },
    },
    admin,
    fp,
    options,
    async () => {},
  );
  const room = (u: User) => current(u.identity, group);
  async function join(u: User, payload?: CommitGroupRequest) {
    if (!payload?.envelope) throw Error('missing');
    const e = payload.envelope;
    const item = create(GroupWelcomeSchema, {
      groupId: e.groupId,
      commitId: e.messageId,
      epoch: e.epoch + 1n,
      joinSeq: BigInt(log.length + 1),
      welcome: payload.welcome,
      context: payload.context,
      devices: active
        .map((v) => v.approved)
        .sort((a, b) =>
          hex(a.binding?.deviceId ?? new Uint8Array()).localeCompare(
            hex(b.binding?.deviceId ?? new Uint8Array()),
          ),
        ),
      ownerDevice: lead.id,
      packageRef: decode(u.keys.ref),
    });
    const warning = await inbox(
      u.identity,
      {
        async readGroupWelcomes() {
          return create(ReadGroupWelcomesResponseSchema, { items: [item] });
        },
        async ackGroupWelcome() {
          return create(AckGroupWelcomeResponseSchema);
        },
      },
      admin,
      fp,
      options,
      async () => {},
    );
    expect(warning).toBe(false);
  }
  await join(bob, request);
  const catchUp = async (u: User) => {
    const r = room(u);
    for (const entry of log.slice(Number(r.cursor) - 1))
      await receiveRoom(u.identity, r, security, entry);
  };
  let removedCursor = '';
  const queued = new Map<string, string>();
  for (let i = 0; i < steps; i++) {
    const op = i < 6 ? [0, 1, 2, 3, 4, 5][i] : pick(11);
    const actor = pick(2) ? lead : peer;
    await catchUp(lead);
    await catchUp(peer);
    const seq = BigInt(log.length + 2);
    if (op === 0 || op === 3) {
      const add = !active.includes(carol);
      trace.push(add ? 'add' : 'remove');
      if (!add) {
        await catchUp(carol);
        removedCursor = room(carol).cursor;
      }
      if (add && carol.identity.groups?.length) {
        carol.keys = await generatePackage(carol.identity, await suite());
        carol.identity.direct = { packages: [carol.keys], chats: [] };
      }
      const other = room(peer);
      enqueueRoom(peer.identity, other, { kind: 'text', text: 'private' });
      const r = room(lead);
      const pending = await prepareChange(
        lead.identity,
        r,
        security,
        { kind: add ? 'add' : 'remove', target: hex(carol.id) },
        add
          ? {
              device: carol.approved,
              data: decode(carol.keys.data),
              ref: decode(carol.keys.ref),
              claim: random(),
            }
          : undefined,
      );
      work(r).pending = pending;
      const payload = fromBinary(CommitGroupRequestSchema, decode(pending.request));
      log.push(create(JournalEntrySchema, { seq, envelope: payload.envelope }));
      active = add ? [owner, bob, carol] : [owner, bob];
      if (add) await join(carol, payload);
      await catchUp(peer);
      const draft = views(peer.identity)[0]?.drafts[0];
      if (!draft?.changed) throw Error('audience');
      decide(peer.identity, other, draft.key);
    } else if (op === 1 || op === 4) {
      const transfer = op === 1;
      trace.push(transfer ? 'transfer' : 'rotate');
      const user = transfer ? lead : actor,
        r = room(user);
      if (!transfer && pick(2)) {
        const loser = user === peer ? lead : peer;
        work(room(loser)).pending = await prepareChange(loser.identity, room(loser), security, {
          kind: 'rotate',
          target: '',
        });
      }
      const pending = await prepareChange(user.identity, r, security, {
        kind: transfer ? 'transfer' : 'rotate',
        target: transfer ? hex(peer.id) : '',
      });
      work(r).pending = pending;
      const payload = fromBinary(CommitGroupRequestSchema, decode(pending.request));
      log.push(create(JournalEntrySchema, { seq, envelope: payload.envelope }));
      if (transfer) [lead, peer] = [peer, lead];
    } else if (op === 6 || op === 7) {
      trace.push('restart');
      actor.identity = JSON.parse(JSON.stringify(actor.identity)) as Identity;
    } else if (op === 8 || op === 9) {
      trace.push('signal');
      if (active.includes(carol)) await catchUp(carol);
      await catchUp(actor);
    } else {
      trace.push('send');
      const r = room(actor);
      enqueueRoom(actor.identity, r, { kind: 'text', text: 'message ' + i });
      const q = work(r).queue[0];
      if (!q) throw Error('queue');
      await seal(actor.identity, r, q);
      if (!q.frame) throw Error('missing');
      const frame = q.frame;
      const submit = () => {
        if (queued.has(q.key)) {
          expect(queued.get(q.key)).toBe(frame);
          return;
        }
        queued.set(q.key, frame);
        log.push(
          create(JournalEntrySchema, { seq, envelope: fromBinary(EnvelopeSchema, decode(frame)) }),
        );
      };
      submit();
      if (pick(2)) {
        actor.identity = structuredClone(actor.identity);
        submit();
        trace.push('retry');
      }
    }
    if (!active.includes(carol) && removedCursor) expect(room(carol).cursor).toBe(removedCursor);
  }
  for (const u of active) await catchUp(u);
  const canonical = room(lead);
  for (const u of active) {
    const r = room(u);
    expect(r.cursor).toBe(String(log.length + 1));
    expect(r.owner).toBe(hex(lead.id));
    expect(audience(r)).toEqual(audience(canonical));
    expect(r.epoch).toBe(canonical.epoch);
    expect(stateOf(r).keySchedule.epochAuthenticator).toEqual(
      stateOf(canonical).keySchedule.epochAuthenticator,
    );
    const keys = work(r).feed.posts.map((p) => p.key);
    expect(keys).toEqual(
      work(canonical)
        .feed.posts.filter((p) => BigInt(p.seq) > BigInt(r.joinSeq))
        .map((p) => p.key),
    );
    expect(new Set(keys).size).toBe(keys.length);
  }
}
const full =
  (globalThis as typeof globalThis & { process?: { env: Record<string, string> } }).process?.env
    .COFFEECHAT_CHAOS === 'full';
const runs = full ? 100 : 2;
const steps = full ? 100 : 12;
it(`chaos ${runs}x${steps} deterministic schedules with real MLS`, async () => {
  for (let i = 1; i <= runs; i++) {
    const trace: string[] = [];
    try {
      await schedule(i, steps, trace);
    } catch (error) {
      throw Error('seed ' + i + ' ' + trace.join(' '), { cause: error });
    }
  }
}, 900000);
