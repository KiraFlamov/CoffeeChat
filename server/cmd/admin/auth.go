package main

import (
	"context"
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
	"time"

	sdk "github.com/ydb-platform/ydb-go-sdk/v3"
	"google.golang.org/protobuf/encoding/protojson"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
)

func issueInvite(ctx context.Context, dsn string, opts []sdk.Option, publicKey string, out io.Writer) error {
	if publicKey == "" {
		return errors.New("COFFEECHAT_ADMIN_PUBLIC_KEY is not set")
	}
	openCtx, cancel := context.WithTimeout(ctx, readyTimeout)
	defer cancel()
	store, err := ydb.OpenWhenReady(openCtx, dsn, nil, opts...)
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), closeTimeout)
		defer cancel()
		_ = store.Close(closeCtx)
	}()
	auth, err := core.ConfigureAuth(store, publicKey, time.Now)
	if err != nil {
		return err
	}
	secret, err := auth.CreateInvite(ctx)
	if err != nil {
		return err
	}
	key, _ := base64.RawURLEncoding.DecodeString(publicKey)
	fingerprint := sha256.Sum256(key)
	return json.NewEncoder(out).Encode(struct {
		Token       string `json:"invite_token"`
		Fingerprint string `json:"admin_fingerprint"`
	}{
		Token: base64.RawURLEncoding.EncodeToString(secret), Fingerprint: hex.EncodeToString(fingerprint[:]),
	})
}

func readBinding(bindingPath string) (*v1.DeviceBinding, error) {
	bindingJSON, err := os.ReadFile(bindingPath) //nolint:gosec // явный путь из аргумента локальной CLI
	if err != nil {
		return nil, fmt.Errorf("read binding: %w", err)
	}
	var binding v1.DeviceBinding
	if err := protojson.Unmarshal(bindingJSON, &binding); err != nil {
		return nil, fmt.Errorf("parse binding: %w", err)
	}
	return &binding, nil
}

func fingerprint(path, publicKey string, out io.Writer) error {
	auth, err := core.ConfigureAuth(nil, publicKey, time.Now)
	if err != nil {
		return err
	}
	if auth == nil {
		return errors.New("COFFEECHAT_ADMIN_PUBLIC_KEY is not set")
	}
	binding, err := readBinding(path)
	if err != nil {
		return err
	}
	digest, err := auth.DeviceFingerprint(binding)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, hex.EncodeToString(digest[:]))
	return err
}

func signDevice(bindingPath, seedPath string, out io.Writer) error {
	binding, err := readBinding(bindingPath)
	if err != nil {
		return err
	}
	seedText, err := os.ReadFile(seedPath) //nolint:gosec // явный путь из аргумента локальной CLI
	if err != nil {
		return fmt.Errorf("read admin seed: %w", err)
	}
	defer clear(seedText)
	seed, err := base64.RawURLEncoding.Strict().DecodeString(strings.TrimSpace(string(seedText)))
	if err != nil || len(seed) != ed25519.SeedSize {
		return errors.New("admin seed file must contain 32 base64url bytes without padding")
	}
	defer clear(seed)
	privateKey := ed25519.NewKeyFromSeed(seed)
	defer clear(privateKey)
	device, err := core.SignDevice(privateKey, binding)
	if err != nil {
		return err
	}
	data, err := protojson.Marshal(&v1.ApproveEnrollmentRequest{Device: device})
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, string(data))
	return err
}
