package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
)

// Only the public request is passed on the command line. The seed arrives over stdin.
func delegate(action, encoded string, input io.Reader, out io.Writer) error {
	var d core.Delegation
	raw, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || json.Unmarshal(raw, &d) != nil || d.Origin != os.Getenv("COFFEECHAT_WEB_ORIGIN") {
		return errors.New("invalid request or site")
	}
	label := action
	if action == "inspect" {
		label = "grant"
	}
	message, err := d.Message(label)
	if err != nil {
		return err
	}
	if action == "inspect" {
		hash := sha256.Sum256(message)
		_, err = fmt.Fprintln(out, hex.EncodeToString(hash[:]))
		return err
	}
	data, err := io.ReadAll(io.LimitReader(input, 128))
	if err != nil {
		return err
	}
	defer clear(data)
	seed, err := base64.RawURLEncoding.Strict().DecodeString(strings.TrimSpace(string(data)))
	if err != nil || len(seed) != ed25519.SeedSize {
		return errors.New("invalid seed")
	}
	defer clear(seed)
	key := ed25519.NewKeyFromSeed(seed)
	defer clear(key)
	if base64.RawURLEncoding.EncodeToString(key[32:]) != os.Getenv("COFFEECHAT_ADMIN_PUBLIC_KEY") {
		return errors.New("wrong root key")
	}
	d.Certificate = base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, message))
	return json.NewEncoder(out).Encode(core.AdminRequest{Action: action, Grant: d})
}
