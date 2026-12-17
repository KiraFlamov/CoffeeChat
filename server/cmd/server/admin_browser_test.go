package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
)

type testKey struct{ kind, id string }
type testRecord struct {
	payload []byte
	expiry  *time.Time
}
type records map[testKey]testRecord
type browserStore struct {
	mu   sync.Mutex
	data records
}

func (s *browserStore) AuthTransaction(ctx context.Context, fn func(context.Context, port.AuthTx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	snapshot := maps.Clone(s.data)
	if err := fn(ctx, snapshot); err != nil {
		return err
	}
	s.data = snapshot
	return nil
}
func (m records) Get(_ context.Context, kind string, id []byte) ([]byte, error) {
	r, ok := m[testKey{kind, string(id)}]
	if !ok || r.expiry != nil && !time.Now().Before(*r.expiry) {
		return nil, port.ErrNotFound
	}
	return r.payload, nil
}
func (m records) Put(_ context.Context, kind string, id, data []byte, expiry *time.Time) error {
	m[testKey{kind, string(id)}] = testRecord{data, expiry}
	return nil
}
func (m records) Delete(_ context.Context, kind string, id []byte) error {
	delete(m, testKey{kind, string(id)})
	return nil
}
func (m records) List(ctx context.Context, kind string) ([]port.AuthRow, error) {
	var out []port.AuthRow
	for k := range m {
		if k.kind == kind {
			if data, err := m.Get(ctx, kind, []byte(k.id)); err == nil {
				out = append(out, port.AuthRow{ID: []byte(k.id), Payload: data})
			}
		}
	}
	return out, nil
}

// Opt-in browser test uses an ephemeral root and no production services.
func TestMobileAdmin(t *testing.T) {
	if os.Getenv("COFFEECHAT_BROWSER_TEST") != "1" {
		t.Skip("requires Playwright Chromium and pnpm")
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var store port.AuthStore = &browserStore{data: records{}}
	if os.Getenv("COFFEECHAT_TEST_LOCAL_YDB") == "1" {
		db, err := ydb.Open(t.Context(), "grpc://localhost:2136/local")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = db.Close(context.Background()) }()
		if _, err = db.Migrate(t.Context()); err != nil {
			t.Fatal(err)
		}
		store = db
	}
	auth, err := core.NewAuth(store, pub, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(withAuthRoutes(http.NotFoundHandler(), auth, "http://localhost:5179"))
	defer api.Close()
	cli := filepath.Join(t.TempDir(), "admin.exe")
	if out, err := exec.CommandContext(t.Context(), "go", "build", "-o", cli, "../admin").CombinedOutput(); err != nil { //nolint:gosec // G204: output is in t.TempDir(), no user-supplied arguments.
		t.Fatal(err, string(out))
	}
	cmd := exec.CommandContext(t.Context(), "python", "-u", "web/test_admin.py")
	cmd.Dir = "../../.."
	cmd.Env = append(os.Environ(), "TEST_ADMIN="+cli, "TEST_SEED="+base64.RawURLEncoding.EncodeToString(key.Seed()), "TEST_PUBLIC="+base64.RawURLEncoding.EncodeToString(pub), "TEST_API="+api.URL, "PYTHONIOENCODING=utf-8")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err = cmd.Run(); err != nil {
		t.Fatal(err)
	}
}
