package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
)

func TestGroupCreate(t *testing.T) {
	testGroupCreate(t, &browserStore{data: records{}})
}
func TestGroupCreateWithYDB(t *testing.T) {
	const dsn = "grpc://localhost:2136/local"
	if os.Getenv("YDB_DSN") != dsn {
		t.Skip("local YDB only")
	}
	db, err := ydb.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close(context.Background()) })
	testGroupCreate(t, &epochBarrier{AuthStore: db, ready: make(chan struct{})})
}

func testGroupCreate(t *testing.T, store port.AuthStore) {
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	random := func(n int) []byte { b := make([]byte, n); _, err := rand.Read(b); check(err); return b }
	encode := func(m proto.Message) []byte { b, err := proto.Marshal(m); check(err); return b }
	admin := testAdminKey(t, "")
	auth, err := core.NewAuth(store, admin.Public().(ed25519.PublicKey), time.Now)
	check(err)
	const origin = "http://localhost:5173"
	srv := httptest.NewServer(withAuthRoutes(http.NotFoundHandler(), auth, origin))
	defer srv.Close()
	client := coffeechatv1connect.NewAuthServiceClient(srv.Client(), srv.URL)
	groups := coffeechatv1connect.NewGroupServiceClient(srv.Client(), srv.URL)
	var ids [][]byte
	group, join := random(16), random(16)
	t.Cleanup(func() {
		err := store.AuthTransaction(context.Background(), func(ctx context.Context, tx port.AuthTx) error {
			for _, id := range ids {
				for _, kind := range []string{"room-index", "room-inbox", "room-version"} {
					if err := tx.Delete(ctx, kind, id); err != nil {
						return err
					}
				}
				for _, kind := range []string{"room-member", "room-cursor"} {
					if err := tx.Delete(ctx, kind, bytes.Join([][]byte{group, id, join}, nil)); err != nil {
						return err
					}
				}
			}
			entry := binary.BigEndian.AppendUint64(bytes.Clone(group), 1)
			key := bytes.Join([][]byte{group, join}, nil)
			for kind, id := range map[string][]byte{"room": group, "room-entry": entry, "room-context": entry, "room-welcome": key, "room-receipt": key} {
				if err := tx.Delete(ctx, kind, id); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			t.Errorf("group cleanup: %v", err)
		}
	})
	tokens := map[string][]byte{}
	loginKeys := map[string]ed25519.PrivateKey{}
	var bearer string
	for range 10 {
		s, id, key := enrollSigningDevice(t, ctx, client, auth, store, admin, origin)
		loginKeys[string(id)] = key
		if len(ids) == 0 {
			bearer = s
		}
		ids = append(ids, id)
		token, err := core.ParseBearer("Bearer " + s)
		check(err)
		tokens[string(id)] = token
		_, err = auth.EnableChatEvents(ctx, token, &v1.EnableChatEventsRequest{Version: 2})
		check(err)
	}
	owner := ids[0]
	a := tokens[string(owner)]
	slices.SortFunc(ids, bytes.Compare)
	e := &v1.Envelope{GroupId: group, MessageId: join, SenderDevice: owner, Kind: v1.EntryKind_ENTRY_KIND_COMMIT, MlsMessage: random(4096)}
	req := &v1.CommitGroupRequest{Envelope: e, Welcome: random(6400)}
	change := &v1.GroupChange{Action: v1.GroupAction_GROUP_ACTION_CREATE, OwnerAfter: owner, MembersAfter: ids}
	c := &v1.GroupCommitContext{MessageId: join}
	var peers [][]byte
	for _, id := range ids {
		change.JoinIdsAfter = append(change.JoinIdsAfter, join)
		if bytes.Equal(id, owner) {
			continue
		}
		peers = append(peers, id)
		p := &v1.PublicKeyPackage{PackageRef: random(32), Data: random(120), ExpiresUnix: time.Now().Add(time.Hour).Unix()}
		_, err = auth.PublishKeyPackages(ctx, tokens[string(id)], &v1.PublishKeyPackagesRequest{Packages: []*v1.PublicKeyPackage{p}})
		check(err)
		claim := &v1.ClaimKeyPackageRequest{RecipientId: id, RequestId: random(16)}
		result, err := auth.ClaimKeyPackage(ctx, a, claim)
		check(err)
		c.Additions = append(c.Additions, result.Device)
		change.PackageRefs = append(change.PackageRefs, p.PackageRef)
		req.ClaimIds = append(req.ClaimIds, claim.RequestId)
	}
	c.Change = encode(change)
	req.Context = encode(c)
	send := func() error {
		msg := testAuthRequest(req, origin)
		msg.Header().Set("Authorization", "Bearer "+bearer)
		got, err := groups.CommitGroup(ctx, msg)
		if err == nil && (got.Msg.GetAck().GetSeq() != 1 || got.Msg.EpochAfter != 1) {
			t.Fatal("bad receipt")
		}
		return err
	}
	// Fill only the last mailbox so the rollback also covers the other claims.
	last := peers[len(peers)-1]
	check(store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		return tx.Put(ctx, "room-inbox", last, []byte("["+string(bytes.Repeat([]byte("{},"), 19))+"{}]"), nil)
	}))
	if err = send(); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("full inbox: %v", err)
	}
	check(store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		for _, k := range []string{"room", "room-index", "room-inbox"} {
			key := peers[0]
			if k == "room" {
				key = group
			}
			if _, err := tx.Get(ctx, k, key); !errors.Is(err, port.ErrNotFound) {
				if err != nil {
					return fmt.Errorf("partial %s: %w", k, err)
				}
				return fmt.Errorf("partial %s", k)
			}
		}
		return tx.Delete(ctx, "room-inbox", last)
	}))
	check(send())
	check(send())
	req.Welcome[0] ^= 1
	if err = send(); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("changed retry: %v", err)
	}
	req.Welcome[0] ^= 1
	page, err := auth.ReadJournal(ctx, a, &v1.ReadJournalRequest{GroupId: group, JoinId: join})
	check(err)
	if len(page.Entries) != 1 || !proto.Equal(page.Entries[0].Envelope, e) {
		t.Fatal("creator journal")
	}
	poll := func(token, interval []byte, after uint64) (*v1.CheckJournalsResponse, error) {
		return auth.CheckJournals(ctx, token, &v1.CheckJournalsRequest{
			GroupIds: [][]byte{group}, Progress: []*v1.GroupProgress{{JoinId: interval, AfterSeq: after}},
		})
	}
	batch, err := poll(a, join, 0)
	check(err)
	if len(batch.Deltas) != 1 || !proto.Equal(batch.Deltas[0].Page, page) || batch.HasGroupWelcomes {
		t.Fatal("unexpected batched creator journal")
	}
	recipient := tokens[string(peers[0])]
	batch, err = poll(recipient, join, 1)
	check(err)
	if !batch.HasGroupWelcomes || len(batch.Deltas) != 1 || len(batch.Deltas[0].Page.Entries) != 0 {
		t.Fatal("expected welcome without prior history")
	}
	if _, err = poll(recipient, join, 0); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatalf("batch exposed history before join: %v", err)
	}
	for i, id := range peers {
		token := tokens[string(id)]
		box, err := auth.ReadGroupWelcomes(ctx, token, &v1.ReadGroupWelcomesRequest{})
		check(err)
		if len(box.Items) != 1 || !bytes.Equal(box.Items[0].PackageRef, change.PackageRefs[i]) || !bytes.Equal(box.Items[0].Context, req.Context) || len(box.Items[0].Devices) != 10 {
			t.Fatal("bad welcome")
		}
		ack := &v1.AckGroupWelcomeRequest{GroupId: group, CommitId: join}
		for range 2 {
			_, err = auth.AckGroupWelcome(ctx, token, ack)
			check(err)
		}
	}
	b := tokens[string(peers[0])]
	if _, err = auth.ReadJournal(ctx, b, &v1.ReadJournalRequest{GroupId: group, JoinId: join}); !errors.Is(err, core.ErrAuthDenied) {
		t.Fatalf("history before join: %v", err)
	}
	for _, stale := range [][]byte{nil, random(16)} {
		if _, err = poll(b, stale, 1); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatalf("batch accepted stale interval: %v", err)
		}
		if _, err = auth.ReadJournal(ctx, b, &v1.ReadJournalRequest{GroupId: group, AfterSeq: 1, JoinId: stale}); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal(err)
		}
		if _, err = auth.AdvanceCursor(ctx, b, &v1.AdvanceCursorRequest{GroupId: group, Seq: 1, JoinId: stale}); !errors.Is(err, core.ErrAuthDenied) {
			t.Fatal(err)
		}
	}
	_, err = auth.ReadJournal(ctx, b, &v1.ReadJournalRequest{GroupId: group, AfterSeq: 1, JoinId: join})
	check(err)
	state, err := auth.GetGroupState(ctx, b, &v1.GetGroupStateRequest{GroupId: group})
	check(err)
	if len(state.Devices) != 10 || state.JoinSeq != 1 || !bytes.Equal(state.JoinId, join) {
		t.Fatal("state")
	}
	check(store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		if _, err := tx.Get(ctx, "room-welcome", bytes.Join([][]byte{group, join}, nil)); !errors.Is(err, port.ErrNotFound) {
			return errors.New("shared welcome retained")
		}
		return nil
	}))

	t.Run("changes", func(t *testing.T) {
		fp := sha256.Sum256(admin.Public().(ed25519.PublicKey))
		testGroupChanges(t, store, auth, groups, bearer, group, join, owner, peers[0], ids, tokens, func(req *v1.RequestLeaveRequest) {
			data := append([]byte("coffeechat/leave/v1\x00"), fp[:]...)
			for _, field := range [][]byte{req.GroupId, req.DeviceId, req.JoinId, req.RequestId} {
				data = append(data, field...)
			}
			req.Signature = ed25519.Sign(loginKeys[string(req.DeviceId)], data)
		})
	})
}
