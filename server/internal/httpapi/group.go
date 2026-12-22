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

type groupHandler struct {
	auth      *core.Auth
	transport port.Transport
}

func NewGroupHandler(auth *core.Auth, origin string, transport port.Transport) (string, http.Handler) {
	path, next := coffeechatv1connect.NewGroupServiceHandler(groupHandler{auth: auth, transport: transport}, connect.WithReadMaxBytes(128<<10))
	return path, withOrigin(next, origin)
}

func (h groupHandler) EnableChatEvents(ctx context.Context, req *connect.Request[v1.EnableChatEventsRequest]) (*connect.Response[v1.EnableChatEventsResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.EnableChatEventsResponse](nil, err)
	}
	return authResponse(h.auth.EnableChatEvents(ctx, token, req.Msg))
}

func (h groupHandler) GetGroupState(ctx context.Context, req *connect.Request[v1.GetGroupStateRequest]) (*connect.Response[v1.GetGroupStateResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.GetGroupStateResponse](nil, err)
	}
	state, err := h.auth.GetGroupState(ctx, token, req.Msg)
	if errors.Is(err, core.ErrGroupUnavailable) {
		return nil, connect.NewError(connect.CodePermissionDenied, err)
	}
	return authResponse(state, err)
}

func (h groupHandler) CommitGroup(ctx context.Context, req *connect.Request[v1.CommitGroupRequest]) (*connect.Response[v1.CommitGroupResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.CommitGroupResponse](nil, err)
	}
	result, err := h.auth.CommitGroup(ctx, token, req.Msg, h.transport)
	var conflict *core.EpochConflict
	if errors.As(err, &conflict) {
		return nil, connect.NewError(connect.CodeAborted, conflict)
	}
	return authResponse(result, err)
}

func (h groupHandler) ReadGroupWelcomes(ctx context.Context, req *connect.Request[v1.ReadGroupWelcomesRequest]) (*connect.Response[v1.ReadGroupWelcomesResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.ReadGroupWelcomesResponse](nil, err)
	}
	return authResponse(h.auth.ReadGroupWelcomes(ctx, token, req.Msg))
}

func (h groupHandler) AckGroupWelcome(ctx context.Context, req *connect.Request[v1.AckGroupWelcomeRequest]) (*connect.Response[v1.AckGroupWelcomeResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.AckGroupWelcomeResponse](nil, err)
	}
	return authResponse(h.auth.AckGroupWelcome(ctx, token, req.Msg))
}

func (h groupHandler) RequestLeave(ctx context.Context, req *connect.Request[v1.RequestLeaveRequest]) (*connect.Response[v1.RequestLeaveResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.RequestLeaveResponse](nil, err)
	}
	return authResponse(h.auth.RequestLeave(ctx, token, req.Msg, h.transport))
}
func (h groupHandler) CloseGroup(ctx context.Context, req *connect.Request[v1.CloseGroupRequest]) (*connect.Response[v1.CloseGroupResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.CloseGroupResponse](nil, err)
	}
	result, err := h.auth.CloseGroup(ctx, token, req.Msg)
	var conflict *core.EpochConflict
	if errors.As(err, &conflict) {
		return nil, connect.NewError(connect.CodeAborted, conflict)
	}
	return authResponse(result, err)
}
