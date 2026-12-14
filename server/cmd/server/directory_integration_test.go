package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"connectrpc.com/connect"
	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
)

func TestDirectoryWithYDB(t *testing.T) {
	if os.Getenv("YDB_DSN") != "grpc://localhost:2136/local" {
		t.Skip("только локальная YDB")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	store, err := ydb.Open(ctx, os.Getenv("YDB_DSN"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close(context.Background()) })
	admin := testAdminKey(t, "")
	auth, err := core.NewAuth(store, admin.Public().(ed25519.PublicKey), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	const origin = "http://localhost:5173"
	srv := httptest.NewServer(withAuthRoutes(http.NotFoundHandler(), auth, origin))
	defer srv.Close()
	directory := coffeechatv1connect.NewDirectoryServiceClient(srv.Client(), srv.URL)
	if _, e := directory.ReadWelcomes(ctx, testAuthRequest(&v1.ReadWelcomesRequest{}, origin)); connect.CodeOf(e) != connect.CodeUnauthenticated {
		t.Fatalf("запрос без сессии: %v", e)
	}
	client := coffeechatv1connect.NewAuthServiceClient(srv.Client(), srv.URL)
	alice, _ := enrollTestDevice(t, ctx, client, auth, store, admin, origin)
	bob, id := enrollTestDevice(t, ctx, client, auth, store, admin, origin)
	a, err := core.ParseBearer("Bearer " + alice)
	if err != nil {
		t.Fatal(err)
	}
	b, err := core.ParseBearer("Bearer " + bob)
	if err != nil {
		t.Fatal(err)
	}
	random := func(n int) []byte { v := make([]byte, n); _, _ = rand.Read(v); return v }
	pkg := &v1.PublicKeyPackage{PackageRef: random(32), Data: random(120), ExpiresUnix: time.Now().Add(time.Hour).Unix()}
	publish := &v1.PublishKeyPackagesRequest{Packages: []*v1.PublicKeyPackage{pkg}}
	if _, err = auth.PublishKeyPackages(ctx, b, publish); err != nil {
		t.Fatal(err)
	}
	type result struct {
		req *v1.ClaimKeyPackageRequest
		err error
	}
	results := make(chan result, 2)
	for range 2 {
		req := &v1.ClaimKeyPackageRequest{RecipientId: id, RequestId: random(16)}
		go func() { _, e := auth.ClaimKeyPackage(ctx, a, req); results <- result{req, e} }()
	}
	first, second := <-results, <-results
	if first.err != nil {
		first, second = second, first
	}
	if first.err != nil || !errors.Is(second.err, core.ErrAuthState) {
		t.Fatalf("выдача одного пакета: %v, %v", first.err, second.err)
	}
	if retry, e := auth.ClaimKeyPackage(ctx, a, first.req); e != nil || !bytes.Equal(retry.KeyPackage.PackageRef, pkg.PackageRef) {
		t.Fatalf("повтор выдачи: %v", e)
	}
	if again, e := auth.PublishKeyPackages(ctx, b, publish); e != nil || again.Available != 0 {
		t.Fatalf("повторная публикация: %v", e)
	}
	create := &v1.CreateDirectChatRequest{RecipientId: id, RequestId: first.req.RequestId, GroupId: random(16), PackageRef: pkg.PackageRef, Commit: random(70), Welcome: random(80)}
	if _, e := auth.CreateDirectChat(ctx, b, create); e == nil {
		t.Fatal("чужая бронь")
	}
	for range 2 {
		if _, e := auth.CreateDirectChat(ctx, a, create); e != nil {
			t.Fatal(e)
		}
	}
	create.Commit[0] ^= 1
	if _, e := auth.CreateDirectChat(ctx, a, create); !errors.Is(e, core.ErrAuthState) {
		t.Fatalf("конфликт commit: %v", e)
	}
	create.Commit[0] ^= 1
	ack := &v1.AckWelcomeRequest{GroupId: create.GroupId}
	if _, e := auth.AckWelcome(ctx, a, ack); e != nil {
		t.Fatal(e)
	}
	for range 2 {
		box, e := auth.ReadWelcomes(ctx, b)
		if e != nil || len(box.Items) != 1 || !bytes.Equal(box.Items[0].Welcome, create.Welcome) {
			t.Fatalf("повтор чтения: %v", e)
		}
	}
	for range 2 {
		if _, e := auth.AckWelcome(ctx, b, ack); e != nil {
			t.Fatal(e)
		}
	}
	if _, e := auth.CreateDirectChat(ctx, a, create); e != nil {
		t.Fatal(e)
	}
	if box, e := auth.ReadWelcomes(ctx, b); e != nil || len(box.Items) != 0 {
		t.Fatalf("после ACK: %v", e)
	}
	if e := auth.RevokeSession(ctx, a); e != nil {
		t.Fatal(e)
	}
	if _, e := auth.ReadWelcomes(ctx, a); !errors.Is(e, core.ErrAuthDenied) {
		t.Fatalf("отозванная сессия: %v", e)
	}
}
