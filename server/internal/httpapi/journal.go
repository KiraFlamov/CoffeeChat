package httpapi

import (
	"context"
	"errors"
	"net/http"

	"connectrpc.com/connect"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type journalHandler struct {
	auth      *core.Auth
	transport port.Transport
}

func NewJournalHandler(auth *core.Auth, origin string, t port.Transport) (string, http.Handler) {
	path, next := coffeechatv1connect.NewJournalServiceHandler(journalHandler{auth, t}, connect.WithReadMaxBytes(12<<10))
	return path, withOrigin(next, origin)
}
func (h journalHandler) SendMessage(ctx context.Context, req *connect.Request[v1.SendMessageRequest]) (*connect.Response[v1.SendMessageResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.SendMessageResponse](nil, err)
	}
	result, err := h.auth.SendMessage(ctx, token, req.Msg, h.transport)
	var conflict *core.EpochConflict
	if errors.As(err, &conflict) {
		return nil, connect.NewError(connect.CodeAborted, conflict)
	}
	return authResponse(result, err)
}
func (h journalHandler) CheckJournals(ctx context.Context, req *connect.Request[v1.CheckJournalsRequest]) (*connect.Response[v1.CheckJournalsResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.CheckJournalsResponse](nil, err)
	}
	return authResponse(h.auth.CheckJournals(ctx, token, req.Msg))
}
func (h journalHandler) ReadJournal(ctx context.Context, req *connect.Request[v1.ReadJournalRequest]) (*connect.Response[v1.ReadJournalResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.ReadJournalResponse](nil, err)
	}
	return authResponse(h.auth.ReadJournal(ctx, token, req.Msg))
}
func (h journalHandler) AdvanceCursor(ctx context.Context, req *connect.Request[v1.AdvanceCursorRequest]) (*connect.Response[v1.AdvanceCursorResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.AdvanceCursorResponse](nil, err)
	}
	return authResponse(h.auth.AdvanceCursor(ctx, token, req.Msg))
}
