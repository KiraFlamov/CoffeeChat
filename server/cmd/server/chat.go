package main

import (
	"context"
	"crypto/rand"
	"net/http"
	"time"

	"github.com/coder/websocket"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/httpapi"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/transport/hub"
)

func withAuthRoutes(base http.Handler, auth *core.Auth, origin string) http.Handler {
	if auth == nil {
		return base
	}
	mux := http.NewServeMux()
	mux.Handle(httpapi.NewAuthHandler(auth, origin))
	mux.Handle(httpapi.NewAdminHandler(auth, origin))
	mux.Handle(httpapi.NewDirectoryHandler(auth, origin))
	connections := hub.New()
	mux.Handle(httpapi.NewGroupHandler(auth, origin, connections))
	mux.Handle(httpapi.NewActivityHandler(auth, origin, connections))
	mux.Handle(httpapi.NewJournalHandler(auth, origin, connections))
	mux.HandleFunc("GET /ws/chat", func(w http.ResponseWriter, r *http.Request) {
		serveChat(w, r, auth, origin, connections)
	})
	mux.Handle("/", base)
	return mux
}

func serveChat(w http.ResponseWriter, r *http.Request, auth *core.Auth, origin string, connections *hub.Hub) {
	if !httpapi.HasOrigin(r, origin) {
		http.Error(w, "origin forbidden", http.StatusForbidden)
		return
	}
	id := rand.Text()
	ctx := r.Context()
	if err := auth.OpenChat(ctx, id); err != nil {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	defer func() { _ = auth.CloseChat(context.WithoutCancel(ctx), id) }()
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: []string{origin}})
	if err != nil {
		return
	}
	defer func() { _ = conn.CloseNow() }()
	conn.SetReadLimit(httpapi.ChatFrameSize)

	readCtx, cancelRead := context.WithTimeout(ctx, 30*time.Second)
	kind, data, err := conn.Read(readCtx)
	cancelRead()
	if err != nil {
		return
	}
	if kind != websocket.MessageBinary {
		_ = conn.Close(websocket.StatusUnsupportedData, "expected binary frame")
		return
	}
	reply, err := httpapi.AuthenticateChatFrame(ctx, auth, id, data)
	if err != nil {
		if reply, err = httpapi.ChatAuthError(err); err == nil {
			_ = conn.Write(ctx, websocket.MessageBinary, reply)
		}
		_ = conn.Close(websocket.StatusPolicyViolation, "chat authentication denied")
		return
	}
	writeCtx, cancelWrite := context.WithTimeout(ctx, messageTimeout)
	err = conn.Write(writeCtx, websocket.MessageBinary, reply)
	cancelWrite()
	if err != nil {
		return
	}
	connections.Register(id, func(ctx context.Context, data []byte) error { return conn.Write(ctx, websocket.MessageBinary, data) })
	defer connections.Unregister(id)
	if _, _, err := conn.Read(ctx); err == nil {
		_ = conn.Close(websocket.StatusUnsupportedData, "chat frames unavailable")
	}
}
