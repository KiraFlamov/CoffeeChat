package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSecurityHeaders(t *testing.T) {
	for _, status := range []int{200, 401, 403, 500} {
		w := httptest.NewRecorder()
		securityHeaders(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		})).ServeHTTP(w, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/", nil))
		if w.Code != status {
			t.Fatalf("got %d, want %d", w.Code, status)
		}
		for key, want := range map[string]string{
			"Strict-Transport-Security": "max-age=31536000",
			"X-Content-Type-Options":    "nosniff",
			"X-Frame-Options":           "DENY",
			"Content-Security-Policy":   "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
			"Referrer-Policy":           "no-referrer",
		} {
			if got := w.Result().Header.Get(key); got != want {
				t.Errorf("HTTP %d: %s = %q, want %q", status, key, got, want)
			}
		}
	}
}
