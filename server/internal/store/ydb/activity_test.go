package ydb_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

func TestConcurrentSettings(t *testing.T) {
	store := openTestStore(t)
	auth, err := core.NewAuth(store, make([]byte, 32), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	id, token := make([]byte, 16), make([]byte, 32)
	rand.Read(id)
	rand.Read(token)
	hash := sha256.Sum256(token)
	expiry := time.Now().Add(time.Minute)
	session, err := json.Marshal(struct {
		Device  []byte
		Expires time.Time
	}{id, expiry})
	if err != nil {
		t.Fatal(err)
	}
	err = store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		if err := tx.Put(ctx, "device", id, []byte("{}"), &expiry); err != nil {
			return err
		}
		return tx.Put(ctx, "session", hash[:], session, &expiry)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
			for _, k := range []string{"device", "activity-settings"} {
				if err := tx.Delete(ctx, k, id); err != nil {
					return err
				}
			}
			return tx.Delete(ctx, "session", hash[:])
		}); err != nil {
			t.Error(err)
		}
	}()
	done := make(chan error, 2)
	for _, on := range []bool{false, true} {
		go func() {
			req := &v1.UpdateSettingsRequest{RequestId: make([]byte, 16), ShowOnline: proto.Bool(on)}
			rand.Read(req.RequestId)
			_, err := auth.UpdateSettings(ctx, token, req)
			done <- err
		}()
	}
	var ok int
	for range 2 {
		err := <-done
		if err == nil {
			ok++
		} else if !errors.Is(err, core.ErrAuthState) {
			t.Error(err)
		}
	}
	state, err := auth.ReadSettings(ctx, token)
	if ok != 1 || err != nil || state.GetRevision() != 1 {
		t.Fatalf("writes %d, revision %d, error %v", ok, state.GetRevision(), err)
	}
}
