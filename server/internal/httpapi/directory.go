package httpapi

import (
	"context"
	"net/http"

	"connectrpc.com/connect"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1/coffeechatv1connect"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
)

func NewDirectoryHandler(auth *core.Auth, origin string) (string, http.Handler) {
	path, next := coffeechatv1connect.NewDirectoryServiceHandler(authHandler{auth}, connect.WithReadMaxBytes(128<<10))
	return path, withOrigin(next, origin)
}
func (h authHandler) PublishKeyPackages(ctx context.Context, req *connect.Request[v1.PublishKeyPackagesRequest]) (*connect.Response[v1.PublishKeyPackagesResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.PublishKeyPackagesResponse](nil, err)
	}
	return authResponse(h.auth.PublishKeyPackages(ctx, token, req.Msg))
}
func (h authHandler) ClaimKeyPackage(ctx context.Context, req *connect.Request[v1.ClaimKeyPackageRequest]) (*connect.Response[v1.ClaimKeyPackageResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.ClaimKeyPackageResponse](nil, err)
	}
	return authResponse(h.auth.ClaimKeyPackage(ctx, token, req.Msg))
}
func (h authHandler) CreateDirectChat(ctx context.Context, req *connect.Request[v1.CreateDirectChatRequest]) (*connect.Response[v1.CreateDirectChatResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.CreateDirectChatResponse](nil, err)
	}
	return authResponse(h.auth.CreateDirectChat(ctx, token, req.Msg))
}
func (h authHandler) ReadWelcomes(ctx context.Context, req *connect.Request[v1.ReadWelcomesRequest]) (*connect.Response[v1.ReadWelcomesResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.ReadWelcomesResponse](nil, err)
	}
	return authResponse(h.auth.ReadWelcomes(ctx, token))
}
func (h authHandler) AckWelcome(ctx context.Context, req *connect.Request[v1.AckWelcomeRequest]) (*connect.Response[v1.AckWelcomeResponse], error) {
	token, err := bearer(req.Header())
	if err != nil {
		return authResponse[v1.AckWelcomeResponse](nil, err)
	}
	return authResponse(h.auth.AckWelcome(ctx, token, req.Msg))
}
