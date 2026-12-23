// Команда container — сервер для Yandex Serverless Containers. Стоит за API Gateway:
// шлюз присылает и запросы HTTP API, и события WebSocket обычными HTTP-запросами.
//
// Переменные окружения:
//
//	PORT     порт, на котором слушает сервер; задаёт платформа (по умолчанию 8080)
//	YDB_DSN  строка подключения к базе, обязательна:
//	         grpcs://ydb.serverless.yandexcloud.net:2135/<путь базы>
//	KILLSWITCH_GATEWAY_ID  если задана, бинарник работает рубильником (ADR-005):
//	         принимает события триггера бюджета и удаляет этот шлюз. База не нужна.
//
// В базу и в Send API сервер ходит от имени сервисного аккаунта контейнера:
// IAM-токен выдаёт сервис метаданных, ключей в окружении нет.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	ycmeta "github.com/ydb-platform/ydb-go-yc-metadata"
	// В образе нет файлов операционной системы, а значит и корневых сертификатов:
	// набор сертификатов встраивается в бинарник (ADR-004).
	_ "golang.org/x/crypto/x509roots/fallback"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/killswitch"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/transport/webpush"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/transport/yc"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/version"
)

const (
	defaultPort = "8080"
	// openTimeout — срок подключения к базе при старте экземпляра.
	openTimeout = 8 * time.Second
	// shutdownTimeout — сколько ждём завершения запросов при остановке экземпляра.
	shutdownTimeout = 5 * time.Second
)

func main() {
	// Журнал в JSON: так его разбирает Cloud Logging.
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx)
	stop()
	if err != nil {
		slog.Error("server failed", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	port := os.Getenv("PORT")
	if port == "" {
		port = defaultPort
	}
	// Тот же образ запускается вторым контейнером — рубильником: один образ,
	// одна сборка и одна отправка в реестр на деплой.
	if gatewayID := os.Getenv("KILLSWITCH_GATEWAY_ID"); gatewayID != "" {
		slog.Info("killswitch started", "port", port, "gateway_id", gatewayID, "version", version.String())
		return serve(ctx, port, killswitch.Handler(killswitch.New(gatewayID)))
	}
	dsn := os.Getenv("YDB_DSN")
	if dsn == "" {
		return errors.New("YDB_DSN is not set")
	}

	// Подключение к базе создаётся один раз на экземпляр контейнера.
	openCtx, cancel := context.WithTimeout(ctx, openTimeout)
	store, err := ydb.Open(openCtx, dsn, ycmeta.WithCredentials(), ycmeta.WithInternalCA())
	cancel()
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		_ = store.Close(closeCtx)
	}()

	system := core.NewSystem(store, yc.New(), version.String(), time.Now)
	auth, err := core.ConfigureAuth(store, os.Getenv("COFFEECHAT_ADMIN_PUBLIC_KEY"), time.Now)
	if err != nil {
		return err
	}
	if auth != nil && os.Getenv("COFFEECHAT_PUSH") == "1" {
		sender, key, err := webpush.New(os.Getenv("COFFEECHAT_VAPID_PRIVATE"), os.Getenv("COFFEECHAT_VAPID_CONTACT"))
		if err != nil {
			return errors.New("invalid Web Push configuration")
		}
		auth.EnablePush(sender, key)
	}
	origin := os.Getenv("COFFEECHAT_WEB_ORIGIN")
	if auth != nil && origin == "" {
		return errors.New("COFFEECHAT_WEB_ORIGIN is not set")
	}
	slog.Info("server started", "port", port, "version", version.String())
	handler := withAuthRoutes(newHandler(system), auth, origin)
	const storage = "https://coffeechat.website.yandexcloud.net"
	if os.Getenv("COFFEECHAT_STATIC_ORIGIN") == storage {
		handler = withWeb(handler, storage, webClient())
	}
	return serve(ctx, port, handler)
}

// serve слушает порт и обслуживает запросы до отмены ctx, затем мягко останавливается.
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Strict-Transport-Security", "max-age=31536000")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func serve(ctx context.Context, port string, handler http.Handler) error {
	var lc net.ListenConfig
	listener, err := lc.Listen(ctx, "tcp", ":"+port)
	if err != nil {
		return fmt.Errorf("listen on port %s: %w", port, err)
	}
	srv := &http.Server{
		Handler:           securityHeaders(handler),
		ReadHeaderTimeout: 10 * time.Second,
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(listener) }()

	select {
	case err := <-serveErr:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("shutdown: %w", err)
	}
	return nil
}
