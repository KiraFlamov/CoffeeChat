package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

// Only arm this on YDB. The in-memory store serializes whole transactions.
// Both competitors must actually read the old room before either can write.
type epochBarrier struct {
	port.AuthStore
	armed   atomic.Bool
	readers atomic.Int32
	ready   chan struct{}
}

func (s *epochBarrier) AuthTransaction(ctx context.Context, fn func(context.Context, port.AuthTx) error) error {
	return s.AuthStore.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		return fn(ctx, barrierTx{tx, s})
	})
}

type barrierTx struct {
	port.AuthTx
	gate *epochBarrier
}

func (tx barrierTx) Get(ctx context.Context, kind string, id []byte) ([]byte, error) {
	data, err := tx.AuthTx.Get(ctx, kind, id)
	if err == nil && kind == "room" && tx.gate.armed.Load() {
		if tx.gate.readers.Add(1) == 2 {
			tx.gate.armed.Store(false)
			close(tx.gate.ready)
		}
		select {
		case <-tx.gate.ready:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return data, err
}

// Start with the ten-member fixture. Remove and readmit the same device so
// that stale data from its previous membership can be exercised over YDB.
func testGroupChanges(t *testing.T, store port.AuthStore, auth *core.Auth, client coffeechatv1connect.GroupServiceClient, bearer string, group, first, owner, target []byte, ids [][]byte, tokens map[string][]byte, sign func(*v1.RequestLeaveRequest)) {
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	random := func(n int) []byte { b := make([]byte, n); _, err := rand.Read(b); check(err); return b }
	encode := func(m proto.Message) []byte { b, err := proto.Marshal(m); check(err); return b }
	a, b := tokens[string(owner)], tokens[string(target)]
	epoch, seq := uint64(1), uint64(1)
	var messages, joins [][]byte
	t.Cleanup(func() {
		err := store.AuthTransaction(context.Background(), func(ctx context.Context, tx port.AuthTx) error {
			for i := uint64(2); i <= seq+1; i++ {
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
			for _, id := range joins {
				if err := tx.Delete(ctx, "room-welcome", bytes.Join([][]byte{group, id}, nil)); err != nil {
					return err
				}
				for _, kind := range []string{"room-cursor", "room-member"} {
					if err := tx.Delete(ctx, kind, bytes.Join([][]byte{group, target, id}, nil)); err != nil {
						return err
					}
				}
			}
			return nil
		})
		if err != nil {
			t.Error(err)
		}
	})
	envelope := func() *v1.Envelope {
		id := random(16)
		messages = append(messages, id)
		return &v1.Envelope{GroupId: group, MessageId: id, SenderDevice: owner, Epoch: epoch, Kind: v1.EntryKind_ENTRY_KIND_COMMIT, MlsMessage: random(100)}
	}
	send := func(r *v1.CommitGroupRequest) (*v1.CommitGroupResponse, error) {
		msg := testAuthRequest(r, "http://localhost:5173")
		msg.Header().Set("Authorization", "Bearer "+bearer)
		got, err := client.CommitGroup(ctx, msg)
		if err != nil {
			return nil, err
		}
		return got.Msg, nil
	}
	current := first
	for round := 0; round < 3; round++ {
		app := envelope()
		app.Kind = v1.EntryKind_ENTRY_KIND_APPLICATION
		post := func() (*v1.SendMessageResponse, error) {
			return auth.SendMessage(ctx, a, &v1.SendMessageRequest{Envelope: app}, nil)
		}
		if round == 0 {
			got, err := post()
			check(err)
			seq++
			if got.Ack.Seq != seq {
				t.Fatal("application seq")
			}
		}
		makeCommit := func(action v1.GroupAction) *v1.CommitGroupRequest {
			e := envelope()
			x := &v1.GroupChange{Action: action, OwnerAfter: owner}
			c := &v1.GroupCommitContext{MessageId: e.MessageId}
			req := &v1.CommitGroupRequest{Envelope: e}
			if action == v1.GroupAction_GROUP_ACTION_REMOVE {
				x.TargetDevice = target
			}
			if action == v1.GroupAction_GROUP_ACTION_ADD {
				joins = append(joins, e.MessageId)
				p := &v1.PublicKeyPackage{PackageRef: random(32), Data: random(120), ExpiresUnix: time.Now().Add(time.Hour).Unix()}
				_, err := auth.PublishKeyPackages(ctx, b, &v1.PublishKeyPackagesRequest{Packages: []*v1.PublicKeyPackage{p}})
				check(err)
				claim := &v1.ClaimKeyPackageRequest{RecipientId: target, RequestId: random(16)}
				result, err := auth.ClaimKeyPackage(ctx, a, claim)
				check(err)
				c.Additions = []*v1.ApprovedDevice{result.Device}
				x.PackageRefs = [][]byte{p.PackageRef}
				req.ClaimIds = [][]byte{claim.RequestId}
				req.Welcome = random(300)
			}
			for _, id := range ids {
				join := first
				if bytes.Equal(id, target) {
					if action != v1.GroupAction_GROUP_ACTION_ADD {
						continue
					}
					join = e.MessageId
				}
				x.MembersAfter = append(x.MembersAfter, id)
				x.JoinIdsAfter = append(x.JoinIdsAfter, join)
			}
			c.Change = encode(x)
			req.Context = encode(c)
			return req
		}
		remove := makeCommit(v1.GroupAction_GROUP_ACTION_REMOVE)
		if round == 0 {
			forged := proto.CloneOf(remove)
			forged.Envelope.SenderDevice = target
			if _, err := auth.CommitGroup(ctx, b, forged, nil); !errors.Is(err, core.ErrAuthDenied) {
				t.Fatalf("non-owner: %v", err)
			}
			// A mismatched interval must roll back both the removal and the index.
			forged = proto.CloneOf(remove)
			var c v1.GroupCommitContext
			var x v1.GroupChange
			check(proto.Unmarshal(forged.Context, &c))
			check(proto.Unmarshal(c.Change, &x))
			x.JoinIdsAfter[0] = random(16)
			c.Change = encode(&x)
			forged.Context = encode(&c)
			if _, err := send(forged); connect.CodeOf(err) != connect.CodeInvalidArgument {
				t.Fatalf("forged join: %v", err)
			}
			_, err := auth.CheckJournals(ctx, b, &v1.CheckJournalsRequest{GroupIds: [][]byte{group}})
			check(err)
		}
		removed, err := send(remove)
		check(err)
		seq++
		epoch++
		if removed.Ack.Seq != seq || removed.EpochAfter != epoch {
			t.Fatal("remove receipt")
		}
		if round == 0 {
			retry, err := post()
			check(err)
			if retry.Ack.Seq != seq-1 {
				t.Fatal("lost message receipt")
			}
		} else {
			var conflict *core.EpochConflict
			if _, err := post(); !errors.As(err, &conflict) || conflict.Current != epoch {
				t.Fatalf("old epoch accepted: %v", err)
			}
		}
		if _, err := auth.CheckJournals(ctx, b, &v1.CheckJournalsRequest{GroupIds: [][]byte{group}}); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatalf("removed access: %v", err)
		}
		box, err := auth.ReadGroupWelcomes(ctx, b, &v1.ReadGroupWelcomesRequest{})
		check(err)
		if len(box.Items) != 0 {
			t.Fatal("unacknowledged welcome survived removal")
		}
		add := makeCommit(v1.GroupAction_GROUP_ACTION_ADD)
		rotate := makeCommit(v1.GroupAction_GROUP_ACTION_ROTATE)
		var added, rotated *v1.CommitGroupResponse
		var addErr, rotateErr error
		switch round {
		case 0:
			added, addErr = send(add)
			rotated, rotateErr = send(rotate)
		case 1:
			rotated, rotateErr = send(rotate)
			added, addErr = send(add)
		default:
			if gate, ok := store.(*epochBarrier); ok {
				gate.armed.Store(true)
			}
			start, done := make(chan struct{}), make(chan struct{})
			go func() { defer close(done); <-start; added, addErr = send(add) }()
			close(start)
			rotated, rotateErr = send(rotate)
			<-done
			if gate, ok := store.(*epochBarrier); ok && gate.readers.Load() != 2 {
				t.Fatal("missing concurrent reads")
			}
		}
		seq++
		epoch++
		if round == 0 {
			check(addErr)
		}
		if round == 1 {
			check(rotateErr)
		}
		winner, loser := added, rotateErr
		if addErr != nil {
			winner, loser = rotated, addErr
		}
		if winner == nil || winner.Ack.Seq != seq || winner.EpochAfter != epoch || connect.CodeOf(loser) != connect.CodeAborted {
			t.Fatalf("race add=%v rotate=%v", addErr, rotateErr)
		}
		if addErr != nil {
			// The failed Add did not consume its reservation. Construct a fresh commit.
			var c v1.GroupCommitContext
			var x v1.GroupChange
			check(proto.Unmarshal(add.Context, &c))
			check(proto.Unmarshal(c.Change, &x))
			add.Envelope = envelope()
			c.MessageId = add.Envelope.MessageId
			joins = append(joins, c.MessageId)
			for i, id := range ids {
				if bytes.Equal(id, target) {
					x.JoinIdsAfter[i] = c.MessageId
				}
			}
			c.Change = encode(&x)
			add.Context = encode(&c)
			_, err = send(add)
			check(err)
			seq++
			epoch++
		}
		retry, err := send(remove)
		check(err)
		if !proto.Equal(retry, removed) {
			t.Fatal("remove retry changed result")
		}
		_, err = auth.AckGroupWelcome(ctx, b, &v1.AckGroupWelcomeRequest{GroupId: group, CommitId: current})
		check(err)
		box, err = auth.ReadGroupWelcomes(ctx, b, &v1.ReadGroupWelcomesRequest{})
		check(err)
		if len(box.Items) != 1 || box.Items[0].JoinSeq != seq || box.Items[0].Epoch != epoch || !bytes.Equal(box.Items[0].CommitId, add.Envelope.MessageId) {
			t.Fatal("wrong welcome after rejoin")
		}
		if _, err = auth.AdvanceCursor(ctx, b, &v1.AdvanceCursorRequest{GroupId: group, JoinId: current, Seq: seq}); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal("stale cursor", err)
		}
		current = add.Envelope.MessageId
		if _, err = auth.ReadJournal(ctx, b, &v1.ReadJournalRequest{GroupId: group, JoinId: current, AfterSeq: seq - 1}); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal("history crossed interval", err)
		}
		_, err = auth.ReadJournal(ctx, b, &v1.ReadJournalRequest{GroupId: group, JoinId: current, AfterSeq: seq})
		check(err)
	}

	t.Run("lifecycle", func(t *testing.T) {
		testLifecycle(t, auth, client, store, group, owner, target, first, current, ids, tokens, seq, epoch, sign)
	})
}
