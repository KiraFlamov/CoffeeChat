package core

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type intervalStore struct {
	port.AuthTx
	rows map[string][]byte
}

func (s intervalStore) AuthTransaction(ctx context.Context, fn func(context.Context, port.AuthTx) error) error {
	return fn(ctx, s)
}
func (s intervalStore) Get(_ context.Context, kind string, id []byte) ([]byte, error) {
	b, ok := s.rows[kind+":"+string(id)]
	if !ok {
		return nil, port.ErrNotFound
	}
	return b, nil
}
func (s intervalStore) Put(_ context.Context, kind string, id, b []byte, _ *time.Time) error {
	s.rows[kind+":"+string(id)] = b
	return nil
}
func TestOnlinePeersOnlyReturnsCurrentDeviceSessions(t *testing.T) {
	ctx := t.Context()
	s := intervalStore{rows: map[string][]byte{}}
	peers := [][]byte{authRandom(16), authRandom(16), authRandom(16), authRandom(16)}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for i, peer := range peers {
		conn := []byte{byte(i + 1)}
		hash := authRandom(32)
		check(s.Put(ctx, "mls-online", peer, conn, nil))
		check(authWrite(ctx, s, "chat", conn, chatConnection{SessionHash: hash}, nil))
		if i != 1 {
			check(authWrite(ctx, s, "device", peer, struct{}{}, nil))
		}
		if i == 2 {
			peer = peers[0]
		}
		if i != 3 {
			check(authWrite(ctx, s, "session", hash, sessionRecord{Device: peer}, nil))
		}
	}
	conns, err := onlinePeers(ctx, s, peers)
	check(err)
	if len(conns) != 1 || conns[0] != "\x01" {
		t.Fatal("notification routed to missing, revoked or mismatched session")
	}
}

func TestRejoinIsolatesCursorsAndHistory(t *testing.T) {
	ctx := t.Context()
	s := intervalStore{rows: map[string][]byte{}}
	a := &Auth{store: s}
	id, group, token := authRandom(16), authRandom(16), authRandom(32)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(authWrite(ctx, s, "session", authHash(token), sessionRecord{Device: id}, nil))
	check(authWrite(ctx, s, "device", id, struct{}{}, nil))
	first := membership{Device: id, JoinID: authRandom(16), JoinSeq: 1}
	second := membership{Device: id, JoinID: authRandom(16), JoinSeq: 8}
	write := func(m membership, next uint64) {
		check(authWrite(ctx, s, groupKind, group, room{Members: []membership{m}, NextSeq: next}, nil))
	}
	check(saveInterval(ctx, s, group, first))
	write(first, 5)
	advance := func(m membership, n uint64) (*v1.AdvanceCursorResponse, error) {
		return a.AdvanceCursor(ctx, token, &v1.AdvanceCursorRequest{GroupId: group, JoinId: m.JoinID, Seq: n})
	}
	_, err := advance(first, 4)
	check(err)
	if err := saveInterval(ctx, s, group, second); !errors.Is(err, ErrAuthState) {
		t.Fatal("overlapping membership", err)
	}
	first.Pending = true
	write(first, 5)
	if _, err := a.CheckJournals(ctx, token, &v1.CheckJournalsRequest{GroupIds: [][]byte{group}}); !errors.Is(err, ErrAuthDenied) {
		t.Fatal("pending membership", err)
	}
	first.LeaveSeq = 5
	check(saveInterval(ctx, s, group, first))
	check(saveInterval(ctx, s, group, second))
	write(second, 12)
	if _, err := advance(first, 11); !errors.Is(err, ErrAuthDenied) {
		t.Fatal("old cursor accepted", err)
	}
	for _, r := range []*v1.ReadJournalRequest{{GroupId: group, JoinId: first.JoinID, AfterSeq: 11}, {GroupId: group, JoinId: second.JoinID, AfterSeq: 7}} {
		if _, err := a.ReadJournal(ctx, token, r); !errors.Is(err, ErrAuthDenied) {
			t.Fatal("history crossed interval", err)
		}
	}
	for _, seq := range []uint64{10, 8} {
		got, err := advance(second, seq)
		check(err)
		if got.Seq != 10 {
			t.Fatal(got)
		}
	}
	old, err := authRead[uint64](ctx, s, cursorKind, intervalKey(group, id, first.JoinID))
	check(err)
	groups, err := authRead[[][]byte](ctx, s, indexKind, id)
	check(err)
	if old != 4 || len(groups) != 1 || !bytes.Equal(groups[0], group) {
		t.Fatal("cursor or reverse index corrupted")
	}
}

func TestLegacyDirectChatVersion(t *testing.T) {
	ctx := t.Context()
	s := intervalStore{rows: map[string][]byte{}}
	a := &Auth{store: s}
	alice, bob, group := authRandom(16), authRandom(16), authRandom(16)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(authWrite(ctx, s, "device", alice, struct{}{}, nil))
	check(authWrite(ctx, s, "session", authHash(alice), sessionRecord{Device: alice}, nil))
	missing := &v1.GetGroupStateRequest{GroupId: authRandom(16)}
	if _, err := a.GetGroupState(ctx, alice, missing); !errors.Is(err, ErrGroupUnavailable) {
		t.Fatalf("missing group with valid session: %v", err)
	}
	if _, err := a.GetGroupState(ctx, bob, missing); !errors.Is(err, ErrAuthDenied) {
		t.Fatalf("missing session: %v", err)
	}
	check(authWrite(ctx, s, "mls-group", group, directGroup{Sender: alice, Recipient: bob, Commit: []byte("existing"), Epoch: 1, NextSeq: 2}, nil))
	for _, step := range []struct {
		device []byte
		want   uint32
	}{{nil, 1}, {alice, 1}, {bob, 2}} {
		if step.device != nil {
			check(authWrite(ctx, s, eventKind, step.device, uint32(2), nil))
		}
		state, err := a.GetGroupState(ctx, alice, &v1.GetGroupStateRequest{GroupId: group})
		check(err)
		if state.EventVersion != step.want {
			t.Fatal(state)
		}
		page, err := a.ReadJournal(ctx, alice, &v1.ReadJournalRequest{GroupId: group})
		check(err)
		if len(page.Entries) != 1 || string(page.Entries[0].Envelope.MlsMessage) != "existing" {
			t.Fatal("lost direct history")
		}
	}
}
