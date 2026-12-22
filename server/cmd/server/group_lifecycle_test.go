package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"slices"
	"testing"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

func testLifecycle(t *testing.T, auth *core.Auth, client coffeechatv1connect.GroupServiceClient, store port.AuthStore, group, owner, target, first, current []byte, ids [][]byte, tokens map[string][]byte, seq, epoch uint64, sign func(*v1.RequestLeaveRequest)) {
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	random := func() []byte { b := make([]byte, 16); _, err := rand.Read(b); check(err); return b }
	encode := func(m proto.Message) []byte { b, err := proto.Marshal(m); check(err); return b }
	header := func(id []byte) string { return "Bearer " + base64.RawURLEncoding.EncodeToString(tokens[string(id)]) }
	others := slices.DeleteFunc(slices.Clone(ids), func(id []byte) bool { return bytes.Equal(id, owner) || bytes.Equal(id, target) })
	successor := others[0]
	leave := &v1.RequestLeaveRequest{GroupId: group, DeviceId: target, JoinId: current, RequestId: random()}
	sign(leave)
	var messages [][]byte
	start := seq
	t.Cleanup(func() {
		err := store.AuthTransaction(context.Background(), func(ctx context.Context, tx port.AuthTx) error {
			for i := start + 1; i <= seq+1; i++ {
				for _, kind := range []string{"room-entry", "room-context"} {
					if err := tx.Delete(ctx, kind, binary.BigEndian.AppendUint64(bytes.Clone(group), i)); err != nil {
						return err
					}
				}
			}
			for _, id := range messages {
				if err := tx.Delete(ctx, "room-receipt", bytes.Join([][]byte{group, id}, nil)); err != nil {
					return err
				}
			}
			return tx.Delete(ctx, "room-leave", bytes.Join([][]byte{group, target, current, leave.RequestId}, nil))
		})
		if err != nil {
			t.Error(err)
		}
	})
	request := func(r *v1.RequestLeaveRequest) error {
		msg := testAuthRequest(r, "http://localhost:5173")
		msg.Header().Set("Authorization", header(r.DeviceId))
		result, err := client.RequestLeave(ctx, msg)
		if err == nil && !result.Msg.Pending {
			t.Fatal("missing pending confirmation")
		}
		return err
	}
	forged := proto.CloneOf(leave)
	forged.Signature[0] ^= 1
	if err := request(forged); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("signature: %v", err)
	}
	stale := proto.CloneOf(leave)
	stale.JoinId = first
	sign(stale)
	if err := request(stale); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("old join: %v", err)
	}
	own := proto.CloneOf(leave)
	own.DeviceId = owner
	own.JoinId = first
	sign(own)
	if err := request(own); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("owner leave: %v", err)
	}
	check(request(leave))
	check(request(leave))
	if _, err := auth.ReadJournal(ctx, tokens[string(target)], &v1.ReadJournalRequest{GroupId: group, JoinId: current, AfterSeq: seq}); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatal("pending reader", err)
	}
	box, err := auth.ReadGroupWelcomes(ctx, tokens[string(target)], &v1.ReadGroupWelcomesRequest{})
	check(err)
	if len(box.Items) != 0 {
		t.Fatal("pending welcome")
	}
	state, err := auth.GetGroupState(ctx, tokens[string(successor)], &v1.GetGroupStateRequest{GroupId: group})
	check(err)
	if len(state.PendingLeaves) != 1 || !proto.Equal(state.PendingLeaves[0], leave) || len(state.Devices) != 9 {
		t.Fatal("missing signed request")
	}
	post := func(id []byte) error {
		msg := random()
		messages = append(messages, msg)
		_, err := auth.SendMessage(ctx, tokens[string(id)], &v1.SendMessageRequest{Envelope: &v1.Envelope{GroupId: group, SenderDevice: id, MessageId: msg, Kind: v1.EntryKind_ENTRY_KIND_APPLICATION, Epoch: epoch, MlsMessage: random()}}, nil)
		return err
	}
	if err := post(successor); !errors.Is(err, core.ErrAuthState) {
		t.Fatal("sending during leave", err)
	}
	roster := slices.Clone(ids)
	leader := owner
	prepare := func(sender, who []byte, transfer bool, proof *v1.RequestLeaveRequest) (*v1.CommitGroupRequest, *v1.GroupChange) {
		next := slices.Clone(roster)
		x := &v1.GroupChange{OwnerAfter: leader, TargetDevice: who, Action: v1.GroupAction_GROUP_ACTION_REMOVE}
		if transfer {
			x.Action = v1.GroupAction_GROUP_ACTION_TRANSFER
			x.OwnerAfter = who
		} else {
			next = slices.DeleteFunc(next, func(id []byte) bool { return bytes.Equal(id, who) })
		}
		x.MembersAfter = next
		for _, id := range next {
			join := first
			if bytes.Equal(id, target) {
				join = current
			}
			x.JoinIdsAfter = append(x.JoinIdsAfter, join)
		}
		msg := random()
		messages = append(messages, msg)
		e := &v1.Envelope{GroupId: group, SenderDevice: sender, MessageId: msg, Kind: v1.EntryKind_ENTRY_KIND_COMMIT, Epoch: epoch, MlsMessage: random()}
		c := &v1.GroupCommitContext{MessageId: msg, Change: encode(x), Leave: proof}
		return &v1.CommitGroupRequest{Envelope: e, Context: encode(c)}, x
	}
	change := func(sender, who []byte, transfer bool, proof *v1.RequestLeaveRequest) error {
		req, x := prepare(sender, who, transfer, proof)
		result, err := auth.CommitGroup(ctx, tokens[string(sender)], req, nil)
		if err == nil {
			roster = x.MembersAfter
			leader = x.OwnerAfter
			seq++
			epoch++
			if result.Ack.Seq != seq || result.EpochAfter != epoch {
				t.Fatal("lifecycle receipt")
			}
		}
		return err
	}
	if err := change(owner, successor, true, nil); !errors.Is(err, core.ErrAuthState) {
		t.Fatal("transfer while paused", err)
	}
	if err := change(successor, target, false, forged); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatal("forged removal", err)
	}
	if err := change(successor, others[1], false, leave); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatal("wrong removal target", err)
	}
	// Both active devices try to finish the same signed leave without the owner.
	left, x := prepare(successor, target, false, state.PendingLeaves[0])
	right, _ := prepare(others[1], target, false, state.PendingLeaves[0])
	results := make(chan error, 2)
	for _, req := range []*v1.CommitGroupRequest{left, right} {
		go func() {
			_, err := auth.CommitGroup(ctx, tokens[string(req.Envelope.SenderDevice)], req, nil)
			results <- err
		}()
	}
	one, two := <-results, <-results
	if one != nil {
		one, two = two, one
	}
	check(one)
	seq++
	epoch++
	var conflict *core.EpochConflict
	if !errors.As(two, &conflict) || conflict.Current != epoch {
		t.Fatalf("expected one leave winner, got %v", two)
	}
	roster = x.MembersAfter
	check(request(leave))
	check(post(successor))
	seq++
	check(change(owner, successor, true, nil))
	if err := change(owner, others[1], false, nil); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatal("old owner", err)
	}
	// Reproduce the absence of an approved device after administrative revocation.
	// Only this fixture's disposable enrollment is affected.
	revoked := others[1]
	check(store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		return tx.Delete(ctx, "device", revoked)
	}))
	if err := post(successor); !errors.Is(err, core.ErrAuthState) {
		t.Fatal("send after revocation", err)
	}
	if err := change(owner, revoked, false, nil); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatal("unprivileged revoke", err)
	}
	check(change(successor, revoked, false, nil))
	check(post(successor))
	seq++
	closeRoom := func(expected uint64, requestID []byte) error {
		msg := testAuthRequest(&v1.CloseGroupRequest{GroupId: group, ExpectedEpoch: expected, RequestId: requestID}, "http://localhost:5173")
		msg.Header().Set("Authorization", header(successor))
		_, err := client.CloseGroup(ctx, msg)
		return err
	}
	if err := closeRoom(epoch, random()); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatal("premature close", err)
	}
	for _, id := range slices.Clone(roster) {
		if !bytes.Equal(id, successor) {
			check(change(successor, id, false, nil))
		}
	}
	if err := closeRoom(epoch-1, random()); connect.CodeOf(err) != connect.CodeAborted {
		t.Fatal("stale close", err)
	}
	closeID := random()
	check(closeRoom(epoch, closeID))
	check(closeRoom(epoch, closeID))
	if err := post(successor); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatal("closed room accepted message", err)
	}
	if _, err := auth.GetGroupState(ctx, tokens[string(successor)], &v1.GetGroupStateRequest{GroupId: group}); !errors.Is(err, core.ErrGroupUnavailable) {
		t.Fatal("closed membership", err)
	}
}
