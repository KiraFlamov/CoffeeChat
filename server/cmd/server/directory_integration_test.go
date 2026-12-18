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
	"google.golang.org/protobuf/proto"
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
	alice, aliceID := enrollTestDevice(t, ctx, client, auth, store, admin, origin)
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
	// Два разных первых commit на одну бронь. Успешный запрос
	// должен воспроизводиться, а проигравший не должен заменить Welcome.
	rival := proto.CloneOf(create)
	rival.Commit[0] ^= 1
	rival.Welcome[0] ^= 1
	start := make(chan struct{})
	type commitResult struct {
		request *v1.CreateDirectChatRequest
		err     error
	}
	commits := make(chan commitResult, 2)
	for _, req := range []*v1.CreateDirectChatRequest{create, rival} {
		go func() {
			<-start
			_, err := auth.CreateDirectChat(ctx, a, req)
			commits <- commitResult{req, err}
		}()
	}
	close(start)
	winner, loser := <-commits, <-commits
	if winner.err != nil {
		winner, loser = loser, winner
	}
	if winner.err != nil || !errors.Is(loser.err, core.ErrAuthState) {
		t.Fatalf("гонка commit: %v, %v", winner.err, loser.err)
	}
	create = winner.request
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
	t.Run("journal", func(t *testing.T) {
		outsider, outsiderID := enrollTestDevice(t, ctx, client, auth, store, admin, origin)
		other, e := core.ParseBearer("Bearer " + outsider)
		if e != nil {
			t.Fatal(e)
		}
		group := create.GroupId
		for _, ids := range [][][]byte{nil, {group, group}, {random(15)}, make([][]byte, 13)} {
			if _, err := auth.CheckJournals(ctx, a, &v1.CheckJournalsRequest{GroupIds: ids}); !errors.Is(err, core.ErrAuthInvalid) {
				t.Fatal("некорректная пачка", err)
			}
		}
		check := &v1.CheckJournalsRequest{GroupIds: [][]byte{group}}
		if result, err := auth.CheckJournals(ctx, other, check); result != nil || !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal("чужой чат", err)
		}
		request := &v1.SendMessageRequest{Envelope: &v1.Envelope{GroupId: group, MessageId: random(16), SenderDevice: aliceID, Epoch: 1, Kind: v1.EntryKind_ENTRY_KIND_APPLICATION, MlsMessage: random(50)}}
		read := &v1.ReadJournalRequest{GroupId: group, AfterSeq: 1, Limit: 1}
		cursor := &v1.AdvanceCursorRequest{GroupId: group, Seq: 1}
		if _, e = auth.ReadJournal(ctx, other, read); !errors.Is(e, core.ErrAuthDenied) {
			t.Fatal("чужое чтение", e)
		}
		if _, e = auth.AdvanceCursor(ctx, other, cursor); !errors.Is(e, core.ErrAuthDenied) {
			t.Fatal("чужой курсор", e)
		}
		if _, e = auth.SendMessage(ctx, b, request, nil); !errors.Is(e, core.ErrAuthDenied) {
			t.Fatal("подмена отправителя", e)
		}
		request.Envelope.Epoch = 2
		if _, e = auth.SendMessage(ctx, a, request, nil); !errors.Is(e, core.ErrAuthState) {
			t.Fatal("эпоха", e)
		}
		request.Envelope.Epoch = 1
		seqs := make(chan uint64, 2)
		for range 2 {
			go func() {
				res, err := auth.SendMessage(ctx, a, request, nil)
				if err != nil {
					t.Error(err)
				}
				seqs <- res.GetAck().GetSeq()
			}()
		}
		first, second := <-seqs, <-seqs
		if first != 2 || second != 2 {
			t.Fatal("повтор", first, second)
		}
		request.Envelope.MlsMessage[0] ^= 1
		if _, e = auth.SendMessage(ctx, a, request, nil); !errors.Is(e, core.ErrAuthState) {
			t.Fatal("конфликт", e)
		}
		request.Envelope.MessageId = random(16)
		request.Envelope.SenderDevice = id
		if res, e := auth.SendMessage(ctx, b, request, nil); e != nil || res.GetAck().GetSeq() != 3 {
			t.Fatal("ответ", e)
		}
		if result, err := auth.CheckJournals(ctx, b, check); err != nil || len(result.LastSeqs) != 1 || result.LastSeqs[0] != 3 {
			t.Fatal("номер после повтора", err)
		}
		for _, n := range []uint64{2, 3} {
			page, e := auth.ReadJournal(ctx, b, read)
			if e != nil || len(page.Entries) != 1 || page.Entries[0].Seq != n || page.HasMore != (n == 2) {
				t.Fatal("страница", e)
			}
			read.AfterSeq = n
		}
		for _, n := range []uint64{3, 2} {
			cursor.Seq = n
			if c, e := auth.AdvanceCursor(ctx, b, cursor); e != nil || c.Seq != 3 {
				t.Fatal("курсор", e)
			}
		}
		// Вторая группа доступна только Алисе и третьему устройству.
		secondPkg := &v1.PublicKeyPackage{PackageRef: random(32), Data: random(120), ExpiresUnix: time.Now().Add(time.Hour).Unix()}
		if _, e = auth.PublishKeyPackages(ctx, a, &v1.PublishKeyPackagesRequest{Packages: []*v1.PublicKeyPackage{secondPkg}}); e != nil {
			t.Fatal(e)
		}
		claim := &v1.ClaimKeyPackageRequest{RecipientId: aliceID, RequestId: random(16)}
		if _, e = auth.ClaimKeyPackage(ctx, other, claim); e != nil {
			t.Fatal(e)
		}
		secondGroup := random(16)
		if _, e = auth.CreateDirectChat(ctx, other, &v1.CreateDirectChatRequest{RecipientId: aliceID, RequestId: claim.RequestId, GroupId: secondGroup, PackageRef: secondPkg.PackageRef, Commit: random(70), Welcome: random(80)}); e != nil {
			t.Fatal(e)
		}
		check.GroupIds = [][]byte{group, secondGroup}
		if result, err := auth.CheckJournals(ctx, a, check); err != nil || len(result.LastSeqs) != 2 || result.LastSeqs[0] != 3 || result.LastSeqs[1] != 1 {
			t.Fatal("порядок журналов", err)
		}
		if result, err := auth.CheckJournals(ctx, b, check); result != nil || !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal("частично доступная пачка", err)
		}
		cursor.Seq = 4
		if _, e = auth.AdvanceCursor(ctx, b, cursor); !errors.Is(e, core.ErrAuthState) {
			t.Fatal("будущий курсор", e)
		}
		request.Envelope.SenderDevice = outsiderID
		request.Envelope.Kind = v1.EntryKind_ENTRY_KIND_COMMIT
		if _, err := auth.SendMessage(ctx, other, request, nil); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal("outsider commit", err)
		}
		request.Envelope.SenderDevice = id
		request.Envelope.Kind = v1.EntryKind_ENTRY_KIND_APPLICATION
		// The two members race to update the same existing epoch.
		type attempt struct {
			token []byte
			req   *v1.SendMessageRequest
			res   *v1.SendMessageResponse
			err   error
		}
		start := make(chan struct{})
		results := make(chan attempt, 2)
		for _, u := range []struct{ token, sender []byte }{{a, aliceID}, {b, id}} {
			go func() {
				r := &v1.SendMessageRequest{Envelope: &v1.Envelope{GroupId: group, MessageId: random(16), SenderDevice: u.sender, Epoch: 1, Kind: v1.EntryKind_ENTRY_KIND_COMMIT, MlsMessage: random(120)}}
				<-start
				res, err := auth.SendMessage(ctx, u.token, r, nil)
				results <- attempt{u.token, r, res, err}
			}()
		}
		close(start)
		win, lose := <-results, <-results
		if win.err != nil {
			win, lose = lose, win
		}
		var conflict *core.EpochConflict
		if win.err != nil || win.res.GetAck().GetSeq() != 4 || !errors.As(lose.err, &conflict) || conflict.Current != 2 {
			t.Fatal("commit race", win.err, lose.err)
		}
		if retry, err := auth.SendMessage(ctx, win.token, win.req, nil); err != nil || retry.GetAck().GetSeq() != 4 {
			t.Fatal("commit retry", err)
		}
		if retry, err := auth.SendMessage(ctx, b, request, nil); err != nil || retry.GetAck().GetSeq() != 3 {
			t.Fatal("old message retry", err)
		}
		request.Envelope.MessageId = random(16)
		if _, err := auth.SendMessage(ctx, b, request, nil); !errors.As(err, &conflict) {
			t.Fatal("stale send", err)
		}
		request.Envelope.Epoch = 2
		if sent, err := auth.SendMessage(ctx, b, request, nil); err != nil || sent.GetAck().GetSeq() != 5 {
			t.Fatal("new epoch", err)
		}
		page, err := auth.ReadJournal(ctx, a, &v1.ReadJournalRequest{GroupId: group, AfterSeq: 3})
		if err != nil || len(page.Entries) != 2 || !proto.Equal(page.Entries[0].Envelope, win.req.Envelope) || !proto.Equal(page.Entries[1].Envelope, request.Envelope) {
			t.Fatal("epoch journal", err)
		}

	})
	if e := auth.RevokeSession(ctx, a); e != nil {
		t.Fatal(e)
	}
	if _, e := auth.ReadWelcomes(ctx, a); !errors.Is(e, core.ErrAuthDenied) {
		t.Fatalf("отозванная сессия: %v", e)
	}
}
