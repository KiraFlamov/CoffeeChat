package webpush

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"time"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	web "github.com/SherClockHolmes/webpush-go"
)

var errUnavailable = errors.New("push unavailable")

type Sender struct {
	client                   web.HTTPClient
	private, public, contact string
}

func New(secret, contact string) (*Sender, []byte, error) {
	raw, err := base64.RawURLEncoding.Strict().DecodeString(secret)
	if err != nil {
		return nil, nil, errUnavailable
	}
	key, err := ecdh.P256().NewPrivateKey(raw)
	if err != nil {
		return nil, nil, errUnavailable
	}
	u, err := url.Parse(contact)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, nil, errUnavailable
	}
	pub := key.PublicKey().Bytes()
	client := &http.Client{
		Timeout:       1500 * time.Millisecond,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport:     &http.Transport{DialContext: dial, DisableKeepAlives: true, MaxResponseHeaderBytes: 16384}}
	return &Sender{client, secret, base64.RawURLEncoding.EncodeToString(pub), contact}, pub, nil
}

var special = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("3fff::/20"),
}

func public(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" || ip.Is6() && !netip.MustParsePrefix("2000::/3").Contains(ip) {
		return false
	}
	for _, prefix := range special {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}
func dial(ctx context.Context, network, address string) (net.Conn, error) {
	host, p, err := net.SplitHostPort(address)
	if err != nil || !port.PushHost(host) || p != "443" {
		return nil, errUnavailable
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, errUnavailable
	}
	for _, ip := range ips {
		if !public(ip) {
			return nil, errUnavailable
		}
	}
	var d net.Dialer
	for _, ip := range ips {
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), p))
		if err != nil {
			continue
		}
		remote, ok := conn.RemoteAddr().(*net.TCPAddr)
		if !ok || remote.Port != 443 || remote.AddrPort().Addr().Unmap() != ip.Unmap() {
			_ = conn.Close()
			return nil, errUnavailable
		}
		return conn, nil
	}
	return nil, errUnavailable
}

func retryAfter(raw string) time.Duration {
	if n, err := strconv.ParseUint(raw, 10, 64); err == nil {
		return time.Duration(min(n, 3600)) * time.Second
	}
	if date, err := http.ParseTime(raw); err == nil {
		return min(time.Hour, max(0, time.Until(date)))
	}
	return 0
}

func (s *Sender) SendEmpty(ctx context.Context, target port.PushTarget, ttl time.Duration) (port.PushResult, error) {
	if !port.ValidPushEndpoint(target.Endpoint) || len(target.Auth) != 16 {
		return port.PushResult{}, errUnavailable
	}
	if _, err := ecdh.P256().NewPublicKey(target.P256dh); err != nil {
		return port.PushResult{}, errUnavailable
	}
	encode := base64.RawURLEncoding.EncodeToString
	sub := &web.Subscription{Endpoint: target.Endpoint, Keys: web.Keys{P256dh: encode(target.P256dh), Auth: encode(target.Auth)}}
	response, err := web.SendNotificationWithContext(ctx, nil, sub, &web.Options{
		HTTPClient: s.client, RecordSize: 128, TTL: int(ttl / time.Second),
		Subscriber: s.contact, VAPIDPrivateKey: s.private, VAPIDPublicKey: s.public,
	})
	if err != nil {
		return port.PushResult{}, errUnavailable
	}
	_ = response.Body.Close() // Only the provider status and headers are used.
	return port.PushResult{Status: response.StatusCode, RetryAfter: retryAfter(response.Header.Get("Retry-After"))}, nil
}
