package core

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"
)

// Even a correctly signed assertion must match the RP, origin, verification flags and intended operation.
func TestAdminAssertion(t *testing.T) {
	pub, root, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	a, err := NewAuth(nil, pub, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	const origin = "https://chat.example"
	d := Delegation{Origin: origin, ID: hex.EncodeToString(authRandom(32)), Key: b64.EncodeToString(spki)}
	msg, err := d.Message("grant")
	if err != nil {
		t.Fatal(err)
	}
	d.Certificate = b64.EncodeToString(ed25519.Sign(root, msg))
	if a.checkGrant(d, "retire", origin) {
		t.Fatal("grant reused for retirement")
	}
	for _, tc := range []struct {
		name, site, rp string
		flags          byte
		cross          bool
	}{
		{"valid", origin, "chat.example", 5, false},
		{"foreign origin", "https://other.example", "chat.example", 5, false},
		{"wrong RP", origin, "other.example", 5, false},
		{"missing verification", origin, "chat.example", 1, false},
		{"missing presence", origin, "chat.example", 4, false},
		{"iframe", origin, "chat.example", 5, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := AdminRequest{ID: d.ID, Action: "approve", Target: hex.EncodeToString(authRandom(32)), Nonce: b64.EncodeToString(authRandom(32))}
			client, err := json.Marshal(map[string]any{"challenge": a.challenge(r), "type": "webauthn.get", "origin": tc.site, "crossOrigin": tc.cross})
			if err != nil {
				t.Fatal(err)
			}
			data := append(authHash([]byte(tc.rp)), tc.flags, 0, 0, 0, 1)
			sig, err := ecdsa.SignASN1(rand.Reader, key, authHash(append(data, authHash(client)...)))
			if err != nil {
				t.Fatal(err)
			}
			r.Client = b64.EncodeToString(client)
			r.Data = b64.EncodeToString(data)
			r.Signature = b64.EncodeToString(sig)
			if (a.assertion(d, r, origin) == nil) != (tc.name == "valid") {
				t.Fatal("unexpected assertion result")
			}
			if tc.name == "valid" {
				other := r
				other.Target = hex.EncodeToString(authRandom(32))
				if a.assertion(d, other, origin) == nil {
					t.Fatal("target substitution")
				}
				other = r
				other.Action = "reject"
				if a.assertion(d, other, origin) == nil {
					t.Fatal("action substitution")
				}
				bad := d
				bad.Certificate = ""
				if a.assertion(bad, r, origin) == nil {
					t.Fatal("missing certificate")
				}
			}
		})
	}
}
