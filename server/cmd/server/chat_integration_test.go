package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/coder/websocket"
	sdk "github.com/ydb-platform/ydb-go-sdk/v3"
	ycmeta "github.com/ydb-platform/ydb-go-yc-metadata"
	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
)

func TestChatAuthenticationWithYDB(t *testing.T) {
	dsn := os.Getenv("YDB_DSN")
	if dsn == "" {
		t.Skip("set YDB_DSN to run against local YDB")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	var options []sdk.Option
	if token := os.Getenv("YDB_ACCESS_TOKEN"); token != "" {
		options = []sdk.Option{sdk.WithAccessTokenCredentials(token), ycmeta.WithInternalCA()}
	}
	store, err := ydb.Open(ctx, dsn, options...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close(context.Background()) })
	api := os.Getenv("COFFEECHAT_TEST_API")
	local := api == ""
	origin := "http://localhost:5173"
	adminPrivate := testAdminKey(t, api)
	adminPublic := adminPrivate.Public().(ed25519.PublicKey)
	auth, err := core.NewAuth(store, adminPublic, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	httpClient := &http.Client{Timeout: 10 * time.Second}
	if api == "" {
		srv := httptest.NewServer(withAuthRoutes(http.NotFoundHandler(), auth, origin))
		defer srv.Close()
		api, httpClient = srv.URL, srv.Client()
	} else {
		origin = os.Getenv("COFFEECHAT_TEST_ORIGIN")
		if origin == "" || len(options) == 0 {
			t.Fatal("remote verification requires origin and YDB credentials")
		}
	}
	checkAuthPreflight(t, ctx, httpClient, api, origin)
	client := coffeechatv1connect.NewAuthServiceClient(httpClient, api)
	authSession, _ := enrollTestDevice(t, ctx, client, auth, store, adminPrivate, origin)
	ticketRequest := testAuthRequest(&v1.IssueWebSocketTicketRequest{}, origin)
	ticketRequest.Header().Set("Authorization", "Bearer "+authSession)
	ticket, err := client.IssueWebSocketTicket(ctx, ticketRequest)
	if err != nil {
		t.Fatal(err)
	}
	wsURL := "ws" + strings.TrimPrefix(api, "http") + "/ws/chat"
	headers := http.Header{"Origin": []string{origin}}
	invalid, response, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{
		"Origin": []string{"http://localhost:5174"},
	}})
	if invalid != nil {
		_ = invalid.CloseNow()
	}
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	// API Gateway can wrap a rejection from the container in a different status.
	if err == nil || response == nil || (local && response.StatusCode != http.StatusForbidden) {
		t.Fatalf("foreign Origin accepted: response %v, error %v", response, err)
	}
	frame, err := proto.Marshal(&v1.ClientFrame{Payload: &v1.ClientFrame_Authenticate{
		Authenticate: &v1.Authenticate{Ticket: ticket.Msg.GetTicket()},
	}})
	if err != nil {
		t.Fatal(err)
	}
	first := exchangeChatFrame(t, ctx, wsURL, headers, frame)
	if first.GetAuthenticated() == nil {
		t.Fatalf("authentication failed: %v", first.GetError())
	}
	second := exchangeChatFrame(t, ctx, wsURL, headers, frame)
	if second.GetError().GetCode() != "unauthenticated" {
		t.Fatalf("reused ticket did not fail: %v", second.GetPayload())
	}
	revoke := testAuthRequest(&v1.RevokeSessionRequest{}, origin)
	revoke.Header().Set("Authorization", "Bearer "+authSession)
	if _, err := client.RevokeSession(ctx, revoke); err != nil {
		t.Fatal(err)
	}
	if _, err := client.IssueWebSocketTicket(ctx, ticketRequest); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("revoked session still in use: %v", err)
	}
}

func testAdminKey(t *testing.T, api string) ed25519.PrivateKey {
	t.Helper()
	if api != "" {
		seed, err := base64.RawURLEncoding.Strict().DecodeString(os.Getenv("COFFEECHAT_TEST_ADMIN_SEED"))
		if err != nil || len(seed) != ed25519.SeedSize {
			t.Fatal("remote verification requires a valid test admin seed")
		}
		return ed25519.NewKeyFromSeed(seed)
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func checkAuthPreflight(t *testing.T, ctx context.Context, client *http.Client, api, origin string) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodOptions, //nolint:gosec // URL задаёт запускающий проверку разработчик
		api+coffeechatv1connect.AuthServiceIssueWebSocketTicketProcedure, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", origin)
	req.Header.Set("Access-Control-Request-Method", http.MethodPost)
	req.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
	response, err := client.Do(req) //nolint:gosec // URL тестового стенда
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode >= 300 || response.Header.Get("Access-Control-Allow-Origin") != origin ||
		!strings.Contains(strings.ToLower(response.Header.Get("Access-Control-Allow-Headers")), "authorization") {
		t.Fatalf("preflight failed: %s, headers %v", response.Status, response.Header)
	}
}

func testAuthRequest[T any](message *T, origin string) *connect.Request[T] {
	r := connect.NewRequest(message)
	r.Header().Set("Origin", origin)
	return r
}

func enrollTestDevice(t *testing.T, ctx context.Context, client coffeechatv1connect.AuthServiceClient,
	auth *core.Auth, store port.AuthStore, admin ed25519.PrivateKey, origin string,
) (string, []byte) {
	t.Helper()
	token, id, _ := enrollSigningDevice(t, ctx, client, auth, store, admin, origin)
	return token, id
}

func enrollSigningDevice(t *testing.T, ctx context.Context, client coffeechatv1connect.AuthServiceClient,
	auth *core.Auth, store port.AuthStore, admin ed25519.PrivateKey, origin string,
) (string, []byte, ed25519.PrivateKey) {
	t.Helper()
	loginPublic, loginPrivate, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	mlsPublic, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	invite, err := auth.CreateInvite(ctx)
	if err != nil {
		t.Fatal(err)
	}
	start, err := client.BeginEnrollment(ctx, testAuthRequest(&v1.BeginEnrollmentRequest{
		InviteToken: invite, LoginKey: loginPublic, MlsKey: mlsPublic,
	}, origin))
	if err != nil {
		t.Fatal(err)
	}
	b := start.Msg.GetBinding()
	t.Cleanup(func() {
		err := store.AuthTransaction(context.Background(), func(ctx context.Context, tx port.AuthTx) error {
			return tx.Delete(ctx, "device", b.GetDeviceId())
		})
		if err != nil {
			t.Errorf("clean up test device: %v", err)
		}
	})
	digest := sha256.Sum256(admin.Public().(ed25519.PublicKey))
	enrollment := append([]byte("coffeechat/enroll/v1\x00"), digest[:]...)
	for _, field := range [][]byte{b.GetInviteId(), b.GetEnrollmentId(), b.GetUserId(), b.GetDeviceId(),
		b.GetLoginKey(), b.GetMlsKey(), start.Msg.GetChallenge()} {
		enrollment = append(enrollment, field...)
	}
	if _, err := client.ProveEnrollment(ctx, testAuthRequest(&v1.ProveEnrollmentRequest{
		EnrollmentId: b.GetEnrollmentId(), LoginSignature: ed25519.Sign(loginPrivate, enrollment),
	}, origin)); err != nil {
		t.Fatal(err)
	}
	device, err := core.SignDevice(admin, b)
	if err != nil {
		t.Fatal(err)
	}
	approval := testAuthRequest(&v1.ApproveEnrollmentRequest{Device: device}, origin)
	for range 2 {
		if _, err := client.ApproveEnrollment(ctx, approval); err != nil {
			t.Fatal(err)
		}
	}
	state, err := client.GetEnrollmentStatus(ctx, testAuthRequest(&v1.GetEnrollmentStatusRequest{
		EnrollmentId: b.GetEnrollmentId(), StatusToken: start.Msg.GetStatusToken(),
	}, origin))
	if err != nil || state.Msg.GetStatus() != v1.EnrollmentStatus_ENROLLMENT_STATUS_APPROVED {
		t.Fatalf("approval unavailable: %v", err)
	}
	login, err := client.BeginSession(ctx, testAuthRequest(&v1.BeginSessionRequest{DeviceId: b.GetDeviceId()}, origin))
	if err != nil {
		t.Fatal(err)
	}
	msg := append([]byte("coffeechat/login/v1\x00"), digest[:]...)
	msg = append(msg, b.GetDeviceId()...)
	msg = append(msg, login.Msg.GetLoginRequestId()...)
	msg = append(msg, login.Msg.GetChallenge()...)
	proof := testAuthRequest(&v1.CompleteSessionRequest{
		DeviceId: b.GetDeviceId(), LoginRequestId: login.Msg.GetLoginRequestId(), LoginSignature: ed25519.Sign(loginPrivate, msg),
	}, origin)
	session, err := client.CompleteSession(ctx, proof)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.CompleteSession(ctx, proof); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("reused challenge did not fail: %v", err)
	}
	return session.Msg.GetBearerToken(), b.GetDeviceId(), loginPrivate
}

func exchangeChatFrame(t *testing.T, ctx context.Context, url string, headers http.Header, frame []byte) *v1.ServerFrame {
	t.Helper()
	conn, response, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()
	if err := conn.Write(ctx, websocket.MessageBinary, frame); err != nil {
		t.Fatal(err)
	}
	kind, data, err := conn.Read(ctx)
	if err != nil || kind != websocket.MessageBinary {
		t.Fatalf("read binary reply: %v, %v", kind, err)
	}
	var reply v1.ServerFrame
	if err := proto.Unmarshal(data, &reply); err != nil {
		t.Fatal(err)
	}
	return &reply
}
