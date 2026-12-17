package core

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"strings"
)

var b64 = base64.RawURLEncoding.Strict()

type Delegation struct {
	Origin      string
	ID          string // SHA-256 of the opaque WebAuthn credential ID
	Key         string // ES256 SubjectPublicKeyInfo
	Certificate string
}
type AdminRequest struct {
	Action, Target, Nonce, ID, Client, Data, Signature, Enrollment, Token string
	Grant                                                                 Delegation
}
type deviceProof struct {
	Grant                          Delegation
	Nonce, Client, Data, Signature string
}

func (d Delegation) public() (*ecdsa.PublicKey, error) {
	raw, err := b64.DecodeString(d.Key)
	if err != nil || b64.EncodeToString(raw) != d.Key {
		return nil, ErrAuthInvalid
	}
	pub, err := x509.ParsePKIXPublicKey(raw)
	key, ok := pub.(*ecdsa.PublicKey)
	if err != nil || !ok || key.Curve != elliptic.P256() {
		return nil, ErrAuthInvalid
	}
	return key, nil
}

// Grant and permanent revocation have distinct signatures. Only the offline root can grant access.
func (d Delegation) Message(action string) ([]byte, error) {
	u, err := url.Parse(d.Origin)
	if err != nil || u.Hostname() == "" || d.Origin != u.Scheme+"://"+u.Host || (u.Scheme != "https" && (u.Scheme != "http" || u.Hostname() != "localhost")) {
		return nil, ErrAuthInvalid
	}
	id, err := hex.DecodeString(d.ID)
	if err != nil || len(id) != 32 || d.ID != hex.EncodeToString(id) || (action != "grant" && action != "retire") {
		return nil, ErrAuthInvalid
	}
	if _, err = d.public(); err != nil {
		return nil, err
	}
	return []byte("coffeechat/" + action + "/v1\x00" + d.Origin + "\x00" + d.ID + "\x00" + d.Key), nil
}

func (a *Auth) checkGrant(d Delegation, action, origin string) bool {
	msg, err := d.Message(action)
	sig, e := b64.DecodeString(d.Certificate)
	return err == nil && e == nil && d.Origin == origin && ed25519.Verify(a.adminKey, msg, sig)
}

func (a *Auth) challenge(r AdminRequest) string {
	return b64.EncodeToString(authHash(a.signedBytes("coffeechat/admin/v1", []byte(r.Nonce+"\x00"+r.Action+"\x00"+r.Target))))
}

func (a *Auth) assertion(d Delegation, r AdminRequest, origin string) error {
	if !a.checkGrant(d, "grant", origin) || d.ID != r.ID || strings.ContainsRune(r.Action, 0) {
		return ErrAuthDenied
	}
	key, err := d.public()
	if err != nil {
		return err
	}
	client, e1 := b64.DecodeString(r.Client)
	data, e2 := b64.DecodeString(r.Data)
	sig, e3 := b64.DecodeString(r.Signature)
	u, _ := url.Parse(origin)
	var c struct {
		Type, Origin, Challenge string
		CrossOrigin             bool
		TopOrigin               string
	}
	if e1 != nil || e2 != nil || e3 != nil || len(client) > 2048 || len(data) < 37 || len(data) > 1024 ||
		!bytes.Equal(data[:32], authHash([]byte(u.Hostname()))) || data[32]&5 != 5 || data[32]&0x40 != 0 || data[32]&0x18 == 0x10 ||
		json.Unmarshal(client, &c) != nil || c.Type != "webauthn.get" || c.Origin != origin || c.CrossOrigin || c.TopOrigin != "" ||
		c.Challenge != a.challenge(r) || !ecdsa.VerifyASN1(key, authHash(append(data, authHash(client)...)), sig) {
		return ErrAuthDenied
	}
	return nil
}
