package webpush

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type stub func(*http.Request) (*http.Response, error)

func (f stub) Do(r *http.Request) (*http.Response, error) { return f(r) }

func TestEmptySignal(t *testing.T) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s, pub, err := New(base64.RawURLEncoding.EncodeToString(key.Bytes()), "https://example.com")
	if err != nil || len(pub) != 65 {
		t.Fatal("configuration")
	}
	target := port.PushTarget{Endpoint: "https://web.push.apple.com/test-marker", P256dh: pub, Auth: make([]byte, 16)}
	calls := 0
	s.client = stub(func(r *http.Request) (*http.Response, error) {
		calls++
		raw, err := io.ReadAll(r.Body)
		if err != nil || len(raw) != 128 || r.Header.Get("TTL") != "60" || !strings.HasPrefix(r.Header.Get("Authorization"), "vapid ") {
			t.Fatal("invalid request")
		}
		if calls == 2 {
			return nil, errors.New(target.Endpoint)
		}
		return &http.Response{StatusCode: 429, Header: http.Header{"Retry-After": {"7200"}}, Body: http.NoBody}, nil
	})
	res, err := s.SendEmpty(context.Background(), target, time.Minute)
	if err != nil || res.Status != 429 || res.RetryAfter != time.Hour {
		t.Fatal("provider result", err)
	}
	_, err = s.SendEmpty(t.Context(), target, time.Minute)
	if !errors.Is(err, errUnavailable) || strings.Contains(err.Error(), "marker") {
		t.Fatal("unsafe error")
	}
	target.Endpoint = "https://example.com/test-marker"
	_, err = s.SendEmpty(t.Context(), target, time.Minute)
	if err == nil || calls != 2 {
		t.Fatal("unknown origin")
	}
}

func TestPublicAddress(t *testing.T) {
	for _, raw := range []string{"127.0.0.1", "169.254.169.254", "10.0.0.1", "192.0.2.1", "100.64.0.2", "::1", "fc00::42", "fe80::1", "::ffff:127.0.0.1", "2001:db8::1", "64:ff9b::a00:1", "2002::1"} {
		if public(netip.MustParseAddr(raw)) {
			t.Fatal(raw)
		}
	}
	for _, raw := range []string{"1.1.1.1", "2606:4700:4700::1111"} {
		if !public(netip.MustParseAddr(raw)) {
			t.Fatal(raw)
		}
	}
}
