package core

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

const (
	authIDSize     = 16
	authSecretSize = 32
	inviteTTL      = 24 * time.Hour
	challengeTTL   = 5 * time.Minute
	sessionTTL     = time.Hour
	ticketTTL      = 30 * time.Second
)

var (
	ErrAuthInvalid = errors.New("invalid authentication input")
	ErrAuthDenied  = errors.New("authentication denied")
	ErrAuthState   = errors.New("registration or connection is not in the required state")
)

// Auth implements the stage 1 device identity and session lifecycle.
type Auth struct {
	pusher         port.Pusher
	vapid          []byte
	online, typing bool
	store          port.AuthStore
	adminKey       ed25519.PublicKey
	fingerprint    [sha256.Size]byte
	now            func() time.Time
}

func NewAuth(store port.AuthStore, adminKey ed25519.PublicKey, now func() time.Time) (*Auth, error) {
	if len(adminKey) != ed25519.PublicKeySize {
		return nil, ErrAuthInvalid
	}
	return &Auth{store: store, adminKey: append(ed25519.PublicKey(nil), adminKey...),
		fingerprint: sha256.Sum256(adminKey), now: now}, nil
}

// ConfigureAuth decodes the base64url public key. An absent key leaves auth disabled.
func ConfigureAuth(store port.AuthStore, encoded string, now func() time.Time) (*Auth, error) {
	if encoded == "" {
		return nil, nil
	}
	key, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("COFFEECHAT_ADMIN_PUBLIC_KEY must contain a base64url Ed25519 public key")
	}
	a, err := NewAuth(store, key, now)
	if err == nil {
		a.online = os.Getenv("COFFEECHAT_ONLINE") == "1"
		a.typing = os.Getenv("COFFEECHAT_TYPING") == "1"
	}
	return a, err
}

func authRandom(size int) []byte {
	data := make([]byte, size)
	_, _ = rand.Read(data) // crypto/rand.Read always fills the buffer or terminates the process.
	return data
}

func authHash(secret []byte) []byte {
	hash := sha256.Sum256(secret)
	return hash[:]
}

func authRead[T any](ctx context.Context, tx port.AuthTx, kind string, id []byte) (T, error) {
	var value T
	data, err := tx.Get(ctx, kind, id)
	if err != nil {
		return value, err
	}
	if err := json.Unmarshal(data, &value); err != nil {
		return value, fmt.Errorf("decode auth record %s: %w", kind, err)
	}
	return value, nil
}

func authWrite(ctx context.Context, tx port.AuthTx, kind string, id []byte, value any, expiry *time.Time) error {
	data, err := json.Marshal(value)
	if err != nil {
		return fmt.Errorf("encode auth record %s: %w", kind, err)
	}
	return tx.Put(ctx, kind, id, data, expiry)
}

func authResult[T any](ctx context.Context, auth *Auth, fn func(context.Context, port.AuthTx) (T, error)) (T, error) {
	var value T
	err := auth.store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		var err error
		value, err = fn(ctx, tx)
		return err
	})
	if errors.Is(err, port.ErrNotFound) {
		err = ErrAuthDenied
	}
	return value, err
}

func (a *Auth) signedBytes(label string, fields ...[]byte) []byte {
	data := append([]byte(label), 0)
	data = append(data, a.fingerprint[:]...)
	for _, field := range fields {
		data = append(data, field...)
	}
	return data
}

func (a *Auth) bindingBytes(label string, b *v1.DeviceBinding) []byte {
	return a.signedBytes(label, b.GetInviteId(), b.GetEnrollmentId(), b.GetUserId(),
		b.GetDeviceId(), b.GetLoginKey(), b.GetMlsKey())
}

func validBinding(b *v1.DeviceBinding) bool {
	return len(b.GetInviteId()) == authIDSize && len(b.GetEnrollmentId()) == authIDSize &&
		len(b.GetUserId()) == authIDSize && len(b.GetDeviceId()) == authIDSize &&
		len(b.GetLoginKey()) == ed25519.PublicKeySize && len(b.GetMlsKey()) == ed25519.PublicKeySize
}

// ParseBearer accepts the canonical token representation used by AuthService.
func ParseBearer(value string) ([]byte, error) {
	const prefix = "Bearer "
	if len(value) != len(prefix)+base64.RawURLEncoding.EncodedLen(authSecretSize) || value[:len(prefix)] != prefix {
		return nil, ErrAuthDenied
	}
	return parseSessionSecret(value[len(prefix):])
}

func parseSessionSecret(value string) ([]byte, error) {
	token, err := base64.RawURLEncoding.Strict().DecodeString(value)
	if err != nil || len(token) != authSecretSize {
		return nil, ErrAuthDenied
	}
	return token, nil
}
