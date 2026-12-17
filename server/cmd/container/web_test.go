package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWeb(t *testing.T) {
	storage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "" || r.Header.Get("Authorization") != "" {
			t.Error("private data forwarded")
		}
		if r.URL.Path == "/assets/missing.js" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/javascript")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, "asset")
	}))
	defer storage.Close()
	h := securityHeaders(withWeb(http.NotFoundHandler(), storage.URL, webClient()))
	for _, tt := range []struct {
		path   string
		status int
		body   string
	}{
		{"/admin", 200, "asset"}, {"/admin.webmanifest", 200, "asset"}, {"/?status", 200, "asset"}, {"/sw.js", 200, "asset"}, {"/assets/index-B_2.js", 200, "asset"}, {"/assets/missing.js", 404, ""}, {"/assets/../bad.js", 404, ""}, {"/private", 404, ""},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequestWithContext(t.Context(), "GET", tt.path, nil)
		r.Header.Set("Authorization", "Bearer test")
		h.ServeHTTP(w, r)
		if w.Code != tt.status || w.Header().Get("X-Frame-Options") != "DENY" || tt.status == 200 && (w.Body.String() != tt.body || w.Header().Get("Content-Security-Policy") != "frame-ancestors 'none'; base-uri 'none'; object-src 'none'") {
			t.Errorf("%s: %d %s", tt.path, w.Code, w.Body.String())
		}
	}
}
