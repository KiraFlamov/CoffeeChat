package ydb_test

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type offlineDelivery struct{ calls atomic.Int32 }

func (*offlineDelivery) Send(context.Context, string, []byte) error { return port.ErrGone }
func (p *offlineDelivery) SendEmpty(context.Context, port.PushTarget, time.Duration) (port.PushResult, error) {
	p.calls.Add(1)
	return port.PushResult{}, context.DeadlineExceeded
}

// Two independent journals compete for the same recipient's gate.
// The provider times out, but both journal writes must stay acknowledged.
func TestConcurrentPushGate(t *testing.T) {
	store := openTestStore(t)
	ctx := t.Context()
	auth, err := core.NewAuth(store, make([]byte, 32), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	delivery := new(offlineDelivery)
	pub := key.PublicKey().Bytes()
	auth.EnablePush(delivery, pub)
	random := func(n int) []byte { v := make([]byte, n); rand.Read(v); return v }
	sender, recipient, token := random(16), random(16), random(32)
	hash := sha256.Sum256(token)
	expiry := time.Now().Add(time.Minute)
	type record struct {
		kind  string
		id    []byte
		value any
	}
	seed := []record{
		{"session", hash[:], map[string]any{"Device": sender, "Expires": expiry}},
		{"device", sender, struct{}{}}, {"device", recipient, struct{}{}},
		{"push-binding", recipient, map[string]any{"ID": random(16), "Key": pub, "Endpoint": "https://web.push.apple.com/test", "P256dh": pub, "Auth": random(16)}},
	}
	cleanup := []record{{"push-gate", recipient, nil}}
	var messages []*v1.SendMessageRequest
	for range 2 {
		group, msg := random(16), random(16)
		seed = append(seed, record{"mls-group", group, map[string]any{"Sender": sender, "Recipient": recipient, "Epoch": 1, "NextSeq": 2}})
		cleanup = append(cleanup, record{"mls-entry", binary.BigEndian.AppendUint64(group, 2), nil}, record{"mls-receipt", append(group, msg...), nil})
		messages = append(messages, &v1.SendMessageRequest{RequestPush: true, Envelope: &v1.Envelope{GroupId: group, MessageId: msg, SenderDevice: sender, Epoch: 1, Kind: v1.EntryKind_ENTRY_KIND_APPLICATION, MlsMessage: random(40)}})
	}
	if err = store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		for _, r := range seed {
			data, e := json.Marshal(r.value)
			if e != nil {
				return e
			}
			if e = tx.Put(ctx, r.kind, r.id, data, &expiry); e != nil {
				return e
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if e := store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
			for _, r := range append(cleanup, seed...) {
				if err := tx.Delete(ctx, r.kind, r.id); err != nil {
					return err
				}
			}
			return nil
		}); e != nil {
			t.Error(e)
		}
	}()
	start := make(chan struct{})
	done := make(chan error, len(messages))
	for _, msg := range messages {
		go func() {
			<-start
			result, e := auth.SendMessage(ctx, token, msg, delivery)
			if e == nil && result.GetAck().GetSeq() != 2 {
				e = fmt.Errorf("unexpected sequence %d", result.GetAck().GetSeq())
			}
			done <- e
		}()
	}
	close(start)
	for range messages {
		if e := <-done; e != nil {
			t.Error(e)
		}
	}
	if n := delivery.calls.Load(); n != 1 {
		t.Errorf("provider attempts = %d, want 1", n)
	}
}
