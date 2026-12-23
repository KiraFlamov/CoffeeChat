package httpapi

import (
	"context"
	"errors"
	"net/http"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
)

func NewAuthHandler(auth *core.Auth, origin string) (string, http.Handler) {
	path, next := coffeechatv1connect.NewAuthServiceHandler(authHandler{auth}, connect.WithReadMaxBytes(4096))
	return path, withOrigin(next, origin)
}
func withOrigin(next http.Handler, origin string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Vary", "Origin")
		// Включая ответы 403. Без явного заголовка шлюз подставляет "*".
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Cache-Control", "no-store")
		if !HasOrigin(r, origin) {
			http.Error(w, "origin forbidden", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", http.MethodPost)
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Connect-Protocol-Version, Connect-Timeout-Ms")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func HasOrigin(r *http.Request, allowed string) bool {
	values := r.Header.Values("Origin")
	return allowed != "" && len(values) == 1 && values[0] == allowed
}

type authHandler struct{ auth *core.Auth }

func authResponse[T any](message *T, err error) (*connect.Response[T], error) {
	switch {
	case err == nil:
		return connect.NewResponse(message), nil
	case errors.Is(err, core.ErrAuthInvalid):
		return nil, connect.NewError(connect.CodeInvalidArgument, core.ErrAuthInvalid)
	case errors.Is(err, core.ErrAuthDenied):
		return nil, connect.NewError(connect.CodeUnauthenticated, core.ErrAuthDenied)
	case errors.Is(err, core.ErrAuthState):
		return nil, connect.NewError(connect.CodeFailedPrecondition, core.ErrAuthState)
	default:
		return nil, connect.NewError(connect.CodeInternal, errors.New("authentication unavailable"))
	}
}

func (h authHandler) BeginEnrollment(ctx context.Context, req *connect.Request[v1.BeginEnrollmentRequest]) (*connect.Response[v1.BeginEnrollmentResponse], error) {
	return authResponse(h.auth.BeginEnrollment(ctx, req.Msg))
}

func (h authHandler) ProveEnrollment(ctx context.Context, req *connect.Request[v1.ProveEnrollmentRequest]) (*connect.Response[v1.ProveEnrollmentResponse], error) {
	return authResponse(h.auth.ProveEnrollment(ctx, req.Msg))
}

func (h authHandler) ApproveEnrollment(ctx context.Context, req *connect.Request[v1.ApproveEnrollmentRequest]) (*connect.Response[v1.ApproveEnrollmentResponse], error) {
	return authResponse(h.auth.ApproveEnrollment(ctx, req.Msg.GetDevice()))
}

func (h authHandler) GetEnrollmentStatus(ctx context.Context, req *connect.Request[v1.GetEnrollmentStatusRequest]) (*connect.Response[v1.GetEnrollmentStatusResponse], error) {
	return authResponse(h.auth.GetEnrollmentStatus(ctx, req.Msg))
}

func (h authHandler) BeginSession(ctx context.Context, req *connect.Request[v1.BeginSessionRequest]) (*connect.Response[v1.BeginSessionResponse], error) {
	return authResponse(h.auth.BeginSession(ctx, req.Msg))
}

func (h authHandler) CompleteSession(ctx context.Context, req *connect.Request[v1.CompleteSessionRequest]) (*connect.Response[v1.CompleteSessionResponse], error) {
	return authResponse(h.auth.CompleteSession(ctx, req.Msg))
}

func (h authHandler) RevokeSession(ctx context.Context, req *connect.Request[v1.RevokeSessionRequest]) (*connect.Response[v1.RevokeSessionResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.RevokeSessionResponse](nil, err)
	}
	return authResponse(&v1.RevokeSessionResponse{}, h.auth.RevokeSession(ctx, token))
}

func (h authHandler) IssueWebSocketTicket(ctx context.Context, req *connect.Request[v1.IssueWebSocketTicketRequest]) (*connect.Response[v1.IssueWebSocketTicketResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.IssueWebSocketTicketResponse](nil, err)
	}
	return authResponse(h.auth.IssueWebSocketTicket(ctx, token))
}

func bearer(headers http.Header) ([]byte, error) {
	values := headers.Values("Authorization")
	if len(values) != 1 {
		return nil, core.ErrAuthDenied
	}
	return core.ParseBearer(values[0])
}

// ChatFrameSize bounds the only accepted chat frame until message delivery is implemented.
const ChatFrameSize = 128

func AuthenticateChatFrame(ctx context.Context, auth *core.Auth, id string, data []byte) ([]byte, error) {
	var frame v1.ClientFrame
	if len(data) > ChatFrameSize || proto.Unmarshal(data, &frame) != nil || frame.GetAuthenticate() == nil {
		return nil, core.ErrAuthInvalid
	}
	result, err := auth.AuthenticateChat(ctx, id, frame.GetAuthenticate().GetTicket(), frame.GetAuthenticate().GetAcceptsTyping())
	if err != nil {
		return nil, err
	}
	return proto.Marshal(&v1.ServerFrame{Payload: &v1.ServerFrame_Authenticated{Authenticated: result}})
}

func ChatAuthError(err error) ([]byte, error) {
	switch {
	case errors.Is(err, core.ErrAuthInvalid):
		return errorFrame("bad_frame", "expected an authentication frame")
	case errors.Is(err, core.ErrAuthDenied), errors.Is(err, core.ErrAuthState):
		return errorFrame("unauthenticated", "chat authentication denied")
	default:
		return InternalError()
	}
}
