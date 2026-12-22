package core

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

func (s intervalStore) Delete(_ context.Context, kind string, id []byte) error {
	delete(s.rows, kind+":"+string(id))
	return nil
}
func (s intervalStore) List(_ context.Context, kind string) ([]port.AuthRow, error) {
	var out []port.AuthRow
	for k, data := range s.rows {
		if id, ok := strings.CutPrefix(k, kind+":"); ok {
			out = append(out, port.AuthRow{ID: []byte(id), Payload: data})
		}
	}
	return out, nil
}

func TestAdminGroupRevocation(t *testing.T) {
	ctx := t.Context()
	s := intervalStore{rows: map[string][]byte{}}
	a := &Auth{store: s, now: time.Now}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	group, join, owner, peer := authRandom(16), authRandom(16), authRandom(16), authRandom(16)
	g := room{Owner: owner, Epoch: 1, NextSeq: 2}
	session := func(id []byte) { check(authWrite(ctx, s, "session", authHash(id), sessionRecord{Device: id}, nil)) }
	for _, id := range [][]byte{owner, peer} {
		check(authWrite(ctx, s, "device", id, &v1.ApprovedDevice{Binding: &v1.DeviceBinding{DeviceId: id}}, nil))
		session(id)
		m := membership{Device: id, JoinID: join, JoinSeq: 1}
		check(saveInterval(ctx, s, group, m))
		g.Members = append(g.Members, m)
	}
	check(authWrite(ctx, s, groupKind, group, g, nil))
	item := inboxItem{group, join, authRandom(32)}
	check(queueWelcome(ctx, s, peer, item))
	check(authWrite(ctx, s, "room-welcome", item.key(), sharedWelcome{Welcome: &v1.GroupWelcome{GroupId: group, CommitId: join}, Remaining: 1}, nil))
	admin := func(action string, id []byte) {
		check(a.change(ctx, s, AdminRequest{Action: action, Target: hex.EncodeToString(id)}, &AdminReply{}))
	}
	send := func(sender []byte) error {
		_, err := a.SendMessage(ctx, sender, &v1.SendMessageRequest{Envelope: &v1.Envelope{GroupId: group, SenderDevice: sender, MessageId: authRandom(16), Kind: v1.EntryKind_ENTRY_KIND_APPLICATION, Epoch: 1, MlsMessage: authRandom(40)}}, nil)
		return err
	}
	paused := func(sender, missing []byte) {
		t.Helper()
		state, err := a.GetGroupState(ctx, sender, &v1.GetGroupStateRequest{GroupId: group})
		check(err)
		if !bytes.Equal(state.OwnerDevice, owner) || len(state.PendingRemovals) != 1 || !bytes.Equal(state.PendingRemovals[0], missing) || len(state.PendingLeaves) != 0 {
			t.Fatal("revocation changed ownership or authorized a voluntary removal")
		}
		if err := send(sender); !errors.Is(err, ErrAuthState) {
			t.Fatalf("send during block: %v", err)
		}
		if err := send(missing); !errors.Is(err, ErrAuthDenied) {
			t.Fatalf("blocked sender: %v", err)
		}
	}
	admin("block", owner)
	paused(peer, owner)
	admin("restore", owner)
	if err := send(owner); !errors.Is(err, ErrAuthDenied) {
		t.Fatal("old session restored", err)
	}
	session(owner)
	check(send(owner))
	admin("block", peer)
	paused(owner, peer)
	admin("remove", peer)
	paused(owner, peer)
	if _, err := s.Get(ctx, "room-welcome", item.key()); !errors.Is(err, port.ErrNotFound) {
		t.Fatal("welcome retained", err)
	}
	items, err := optionalRecord[[]inboxItem](ctx, s, inboxKind, peer)
	check(err)
	if len(items) != 0 {
		t.Fatal("inbox retained")
	}
}
