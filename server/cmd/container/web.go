package main

import (
	"io"
	"net/http"
	"regexp"
	"time"
)

var assetPath = regexp.MustCompile(`^/assets/[a-zA-Z0-9_-]+\.(js|css|wasm|woff2)$`)

// staticFiles — файлы сборки вне /assets/. Тот же список должен быть в deploy/gateway.yaml.
var staticFiles = map[string]bool{
	"/index.html": true, "/sw.js": true,
	"/chat.webmanifest": true, "/chat-180.png": true, "/chat-192.png": true, "/chat-512.png": true,
	"/admin.webmanifest": true, "/admin-192.png": true, "/admin-512.png": true,
}

func withWeb(next http.Handler, origin string, client *http.Client) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		path := r.URL.Path
		if path == "/" || path == "/admin" || path == "/admin/" {
			path = "/index.html"
		}
		if !staticFiles[path] && !assetPath.MatchString(path) {
			next.ServeHTTP(w, r)
			return
		}
		// Передаём только путь файла. Заголовки браузера и параметры запроса остаются на шлюзе.
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, origin, nil)
		if err != nil {
			http.Error(w, "invalid origin", http.StatusInternalServerError)
			return
		}
		req.URL.Path = path
		if r.Method == http.MethodHead {
			req.Method = http.MethodHead
		}
		res, err := client.Do(req)
		if err != nil {
			http.Error(w, "storage unavailable", http.StatusBadGateway)
			return
		}
		defer func() { _ = res.Body.Close() }()
		if res.StatusCode == http.StatusNotFound {
			http.NotFound(w, r)
			return
		}
		if res.StatusCode != http.StatusOK {
			http.Error(w, "storage unavailable", http.StatusBadGateway)
			return
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
		h.Set("Content-Type", res.Header.Get("Content-Type"))
		h.Set("Cache-Control", res.Header.Get("Cache-Control"))
		if r.Method == http.MethodGet {
			_, _ = io.Copy(w, res.Body)
		}
	})
}

func webClient() *http.Client {
	return &http.Client{Timeout: 7 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}
