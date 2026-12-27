package main

import (
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/httpapi"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/transport/yc"
)

func withAuthRoutes(base http.Handler, auth *core.Auth, origin string) http.Handler {
	if auth == nil {
		return base
	}
	mux := http.NewServeMux()
	mux.Handle(httpapi.NewAuthHandler(auth, origin))
	mux.Handle(httpapi.NewAdminHandler(auth, origin))
	mux.Handle(httpapi.NewDirectoryHandler(auth, origin))
	connections := yc.New()
	mux.Handle(httpapi.NewGroupHandler(auth, origin, connections))
	mux.Handle(httpapi.NewActivityHandler(auth, origin, connections))
	mux.Handle(httpapi.NewJournalHandler(auth, origin, connections))
	mux.HandleFunc("/ws/chat", func(w http.ResponseWriter, r *http.Request) {
		serveChatEvent(w, r, auth, origin)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
		}
		base.ServeHTTP(w, r)
	})
	return mux
}

func serveChatEvent(w http.ResponseWriter, r *http.Request, auth *core.Auth, origin string) {
	id := r.Header.Get(headerConnectionID)
	if id == "" {
		http.Error(w, "missing connection id", http.StatusBadRequest)
		return
	}
	ctx := r.Context()
	switch r.Header.Get(headerEventType) {
	case eventConnect:
		if !httpapi.HasOrigin(r, origin) {
			http.Error(w, "origin forbidden", http.StatusForbidden)
			return
		}
		if err := auth.OpenChat(ctx, id); err != nil {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
	case eventDisconnect:
		if err := auth.CloseChat(ctx, id); err != nil {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
	case eventMessage:
		serveChatMessage(w, r, auth, id)
	default:
		http.Error(w, "unknown event type", http.StatusBadRequest)
	}
}

func serveChatMessage(w http.ResponseWriter, r *http.Request, auth *core.Auth, id string) {
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, httpapi.ChatFrameSize))
	if err != nil || mediaType != binaryContentType {
		err = core.ErrAuthInvalid
	}
	var reply []byte
	if err == nil {
		reply, err = httpapi.AuthenticateChatFrame(r.Context(), auth, id, data)
	}
	if err != nil {
		if errors.Is(err, core.ErrAuthInvalid) || errors.Is(err, core.ErrAuthDenied) || errors.Is(err, core.ErrAuthState) {
			// Шлюз сам владеет сокетом. Удаляем запись, чтобы второй кадр не мог войти.
			if closeErr := auth.CloseChat(r.Context(), id); closeErr != nil {
				slog.WarnContext(r.Context(), "chat authentication cleanup failed")
			}
		}
		reply, err = httpapi.ChatAuthError(err)
	}
	if err != nil {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", binaryContentType)
	_, _ = w.Write(reply) //nolint:gosec // ответ содержит двоичный Protobuf с фиксированными полями
}
