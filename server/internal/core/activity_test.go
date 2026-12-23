package core

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	"google.golang.org/protobuf/proto"
)

func activityFixture(t *testing.T) (*Auth, intervalStore, []byte, []byte) {
	t.Helper()
	s := intervalStore{rows: map[string][]byte{}}
	a := &Auth{store: s, now: time.Now}
	x, y := authRandom(16), authRandom(16)
	for _, id := range [][]byte{x, y} {
		if err := authWrite(t.Context(), s, "device", id, struct{}{}, nil); err != nil {
			t.Fatal(err)
		}
		if err := authWrite(t.Context(), s, "session", authHash(id), sessionRecord{Device: id}, nil); err != nil {
			t.Fatal(err)
		}
	}
	return a, s, x, y
}

func TestActivitySettings(t *testing.T) {
	ctx := t.Context()
	a, s, x, y := activityFixture(t)
	before, err := a.ReadSettings(ctx, x)
	if err != nil || before.ShowOnline || before.ShowTyping || len(before.ApplicationServerKey) > 0 {
		t.Fatal("unsafe default")
	}
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b := &v1.PushBinding{Endpoint: "https://wns2-bn3p.notify.windows.com/test", Auth: authRandom(16), P256Dh: key.PublicKey().Bytes()}
	r := &v1.UpdateSettingsRequest{RequestId: authRandom(16), Subscription: &v1.UpdateSettingsRequest_Bind{Bind: b}, ShowTyping: proto.Bool(true)}
	if _, err = a.UpdateSettings(ctx, x, r); !errors.Is(err, ErrAuthState) {
		t.Fatal("disabled push accepted")
	}
	a.vapid = key.PublicKey().Bytes()
	first, err := a.UpdateSettings(ctx, x, r)
	if err != nil || first.Revision != 1 || len(first.SubscriptionId) != 16 {
		t.Fatal("bind", err)
	}
	repeat, err := a.UpdateSettings(ctx, x, r)
	if err != nil || !proto.Equal(first, repeat) {
		t.Fatal("retry", err)
	}
	r.ShowOnline = proto.Bool(true)
	if _, err = a.UpdateSettings(ctx, x, r); !errors.Is(err, ErrAuthInvalid) {
		t.Fatal("changed retry")
	}
	r.RequestId = authRandom(16)
	if _, err = a.UpdateSettings(ctx, x, r); !errors.Is(err, ErrAuthState) {
		t.Fatal("revision")
	}
	if _, err = a.UpdateSettings(ctx, y, r); !errors.Is(err, ErrAuthState) {
		t.Fatal("endpoint reused")
	}
	r.Revision = 1
	second, err := a.UpdateSettings(ctx, x, r)
	if err != nil || bytes.Equal(first.SubscriptionId, second.SubscriptionId) {
		t.Fatal("replacement", err)
	}
	r = &v1.UpdateSettingsRequest{Revision: 2, RequestId: authRandom(16), Subscription: &v1.UpdateSettingsRequest_UnbindId{UnbindId: first.SubscriptionId}}
	if _, err = a.UpdateSettings(ctx, x, r); !errors.Is(err, ErrAuthState) {
		t.Fatal("stale unbind")
	}
	a.vapid = nil
	r.Subscription = &v1.UpdateSettingsRequest_UnbindId{UnbindId: second.SubscriptionId}
	if _, err = a.UpdateSettings(ctx, x, r); err != nil {
		t.Fatal(err)
	}
	if len(s.rows) != 5 {
		t.Fatal("orphaned records")
	}
	if err = clearActivity(ctx, s, x); err != nil || len(s.rows) != 4 {
		t.Fatal("cleanup", err)
	}
}
func TestPushOrigin(t *testing.T) {
	for _, url := range []string{"https://localhost/x", "https://wns2-bn3p.notify.windows.com.evil.com/x", "https://bad@wns2-bn3p.notify.windows.com/x", "http://wns2-bn3p.notify.windows.com/x", "https://wns2-bn3p.notify.windows.com/x#x", "https://wns2-bn3p.notify.windows.com:404/x"} {
		if port.ValidPushEndpoint(url) {
			t.Fatal("invalid origin accepted")
		}
	}
}

type hintTransport struct{ frames [][]byte }

func (h *hintTransport) Send(_ context.Context, _ string, data []byte) error {
	h.frames = append(h.frames, data)
	return nil
}
func TestTypingAndPresence(t *testing.T) {
	ctx := t.Context()
	a, s, x, y := activityFixture(t)
	now := time.Now()
	a.now = func() time.Time { return now }
	group := authRandom(16)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(authWrite(ctx, s, "mls-group", group, directGroup{Sender: x, Recipient: y, Epoch: 4, NextSeq: 2}, nil))
	check(s.Put(ctx, "mls-online", y, []byte("c"), nil))
	conn := chatConnection{SessionHash: authHash(y)}
	check(authWrite(ctx, s, "chat", []byte("c"), conn, nil))
	req := &v1.CheckJournalsRequest{GroupIds: [][]byte{group}, OnlineGroupId: group}
	result, err := a.CheckJournals(ctx, x, req)
	check(err)
	if result.Online != nil {
		t.Fatal("disabled online")
	}
	a.online = true
	result, err = a.CheckJournals(ctx, x, req)
	check(err)
	if result.Online == nil || len(result.Online.DeviceIds) > 0 {
		t.Fatal("hidden peer")
	}
	_, err = a.UpdateSettings(ctx, y, &v1.UpdateSettingsRequest{RequestId: authRandom(16), ShowOnline: proto.Bool(true)})
	check(err)
	result, err = a.CheckJournals(ctx, x, req)
	check(err)
	if result.Online != nil {
		t.Fatal("snapshot gate")
	}
	now = now.Add(180 * time.Second)
	result, err = a.CheckJournals(ctx, x, req)
	check(err)
	if len(result.GetOnline().GetDeviceIds()) != 1 || !bytes.Equal(result.Online.DeviceIds[0], y) {
		t.Fatal("missing peer")
	}
	a.typing = true
	h := &hintTransport{}
	typing := &v1.SetTypingRequest{GroupId: group, Epoch: 4}
	if _, err = a.SetTyping(ctx, x, typing, h); !errors.Is(err, ErrAuthState) {
		t.Fatal("default visibility")
	}
	_, err = a.UpdateSettings(ctx, x, &v1.UpdateSettingsRequest{RequestId: authRandom(16), ShowTyping: proto.Bool(true)})
	check(err)
	_, err = a.SetTyping(ctx, x, typing, h)
	check(err)
	conn.AcceptsTyping = true
	check(authWrite(ctx, s, "chat", []byte("c"), conn, nil))
	_, err = a.SetTyping(ctx, x, typing, h)
	check(err)
	if len(h.frames) != 0 {
		t.Fatal("old client or gate")
	}
	now = now.Add(5 * time.Second)
	_, err = a.SetTyping(ctx, x, typing, h)
	check(err)
	if len(h.frames) != 1 {
		t.Fatal("no frame")
	}
	var f v1.ServerFrame
	check(proto.Unmarshal(h.frames[0], &f))
	if !bytes.Equal(f.GetTypingHint().GetSenderDevice(), x) || f.GetTypingHint().GetExpiresUnixMs() != now.Add(6*time.Second).UnixMilli() {
		t.Fatal("wrong hint")
	}
}

type testPusher struct {
	calls  int
	status int
	delay  time.Duration
	after  func()
}

func (p *testPusher) SendEmpty(_ context.Context, _ port.PushTarget, ttl time.Duration) (port.PushResult, error) {
	p.calls++
	if ttl != time.Minute {
		panic("wrong TTL")
	}
	if p.after != nil {
		p.after()
	}
	return port.PushResult{Status: p.status, RetryAfter: p.delay}, nil
}

func TestPushRetryAfterStartsAtResponse(t *testing.T) {
	ctx := t.Context()
	for _, delay := range []time.Duration{time.Second, 30 * time.Second} {
		t.Run(delay.String(), func(t *testing.T) {
			a, s, x, y := activityFixture(t)
			start := time.Now()
			now := start
			a.now = func() time.Time { return now }
			p := &testPusher{status: 429, delay: delay, after: func() { now = now.Add(time.Second) }}
			key, err := ecdh.P256().GenerateKey(rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			a.EnablePush(p, key.PublicKey().Bytes())
			b := &v1.PushBinding{Endpoint: "https://web.push.apple.com/test", P256Dh: a.vapid, Auth: authRandom(16)}
			_, err = a.UpdateSettings(ctx, y, &v1.UpdateSettingsRequest{RequestId: authRandom(16), Subscription: &v1.UpdateSettingsRequest_Bind{Bind: b}})
			if err != nil {
				t.Fatal(err)
			}
			group := authRandom(16)
			if err := authWrite(ctx, s, "mls-group", group, directGroup{Sender: x, Recipient: y, Epoch: 1, NextSeq: 2}, nil); err != nil {
				t.Fatal(err)
			}
			a.pushOffline(ctx, y, &v1.Envelope{GroupId: group, SenderDevice: x, Epoch: 1})
			until, err := authRead[time.Time](ctx, s, "push-gate", y)
			want := start.Add(max(30*time.Second, time.Second+delay))
			if err != nil || !until.Equal(want) {
				t.Fatalf("gate = %v, want %v (%v)", until, want, err)
			}
		})
	}
}

func TestPushOnlyOnFirstAppend(t *testing.T) {
	ctx := t.Context()
	a, s, x, y := activityFixture(t)
	now := time.Now()
	a.now = func() time.Time { return now }
	p := &testPusher{status: 429, delay: 2 * time.Hour}
	a.pusher = p
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	a.vapid = key.PublicKey().Bytes()
	bind := func(rev uint64) {
		b := &v1.PushBinding{Endpoint: "https://wns2-bn3p.notify.windows.com/abc", P256Dh: a.vapid, Auth: authRandom(16)}
		if _, err := a.UpdateSettings(ctx, y, &v1.UpdateSettingsRequest{Revision: rev, RequestId: authRandom(16), Subscription: &v1.UpdateSettingsRequest_Bind{Bind: b}}); err != nil {
			t.Fatal(err)
		}
	}
	bind(0)
	group := authRandom(16)
	if err := authWrite(ctx, s, "mls-group", group, directGroup{Sender: x, Recipient: y, Epoch: 1, NextSeq: 2}, nil); err != nil {
		t.Fatal(err)
	}
	e := &v1.Envelope{GroupId: group, SenderDevice: x, MessageId: authRandom(16), Kind: v1.EntryKind_ENTRY_KIND_APPLICATION, Epoch: 1, MlsMessage: authRandom(40)}
	send := func(push bool, want int) {
		if _, err := a.SendMessage(ctx, x, &v1.SendMessageRequest{Envelope: e, RequestPush: push}, &hintTransport{}); err != nil {
			t.Fatal(err)
		}
		if p.calls != want {
			t.Fatalf("calls %d want %d", p.calls, want)
		}
	}
	send(false, 0)
	send(true, 0)
	e.MessageId = authRandom(16)
	send(true, 1)
	now = now.Add(59 * time.Minute)
	e.MessageId = authRandom(16)
	send(true, 1)
	now = now.Add(time.Minute)
	send(true, 1)
	p.status = 410
	p.after = func() { bind(1) }
	e.MessageId = authRandom(16)
	send(true, 2)
	p.after = nil
	now = now.Add(31 * time.Second)
	e.MessageId = authRandom(16)
	send(true, 3)
	now = now.Add(31 * time.Second)
	e.MessageId = authRandom(16)
	send(true, 3)
	st, err := a.ReadSettings(ctx, y)
	if err != nil || st.Revision != 3 || len(st.SubscriptionId) > 0 {
		t.Fatal("expired binding not cleared")
	}
}
