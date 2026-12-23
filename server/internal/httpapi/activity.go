package httpapi

import (
	"context"
	"net/http"

	"connectrpc.com/connect"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type activityHandler struct {
	auth      *core.Auth
	transport port.Transport
}

func NewActivityHandler(auth *core.Auth, origin string, t port.Transport) (string, http.Handler) {
	path, next := coffeechatv1connect.NewActivityServiceHandler(activityHandler{auth, t}, connect.WithReadMaxBytes(8192))
	return path, withOrigin(next, origin)
}
func (h activityHandler) ReadSettings(ctx context.Context, req *connect.Request[v1.ReadSettingsRequest]) (*connect.Response[v1.ReadSettingsResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.ReadSettingsResponse](nil, err)
	}
	return authResponse(h.auth.ReadSettings(ctx, token))
}
func (h activityHandler) UpdateSettings(ctx context.Context, req *connect.Request[v1.UpdateSettingsRequest]) (*connect.Response[v1.UpdateSettingsResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.UpdateSettingsResponse](nil, err)
	}
	return authResponse(h.auth.UpdateSettings(ctx, token, req.Msg))
}
func (h activityHandler) SetTyping(ctx context.Context, req *connect.Request[v1.SetTypingRequest]) (*connect.Response[v1.SetTypingResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.SetTypingResponse](nil, err)
	}
	return authResponse(h.auth.SetTyping(ctx, token, req.Msg, h.transport))
}
