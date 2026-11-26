// Package killswitch — автоматический рубильник стенда (ADR-005). Триггер бюджета
// Yandex Cloud вызывает контейнер-рубильник, и тот удаляет API Gateway стенда:
// запросы снаружи перестают доходить и стоить денег. Контейнер, база и фронтенд
// остаются на месте; включить стенд обратно — task start ENV=<стенд>.
//
// Пакет — инфраструктурный, ядро (core) о нём не знает.
package killswitch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"time"
)

const (
	// DefaultAPIURL — REST API сервиса API Gateway.
	DefaultAPIURL = "https://serverless-apigateway.api.cloud.yandex.net"
	// DefaultTokenURL — сервис метаданных: выдаёт IAM-токен сервисного аккаунта контейнера.
	DefaultTokenURL = "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token" //nolint:gosec // это адрес, а не секрет

	requestTimeout = 10 * time.Second
	// maxEventBody — предел тела события от триггера: там несколько коротких полей.
	maxEventBody = 64 << 10
	maxErrorBody = 300
	maxTokenBody = 16 << 10
)

// Event — тело запроса от триггера бюджета. Формат:
// https://yandex.cloud/ru/docs/serverless-containers/concepts/trigger/budget-trigger
type Event struct {
	Messages []Message `json:"messages"`
}

// Message — одно уведомление бюджета.
type Message struct {
	BillingAccountID  string  `json:"billing_account_id"`
	BudgetID          string  `json:"budget_id"`
	BudgetDisplayName string  `json:"budget_display_name"`
	Amount            float64 `json:"amount"`
	Currency          string  `json:"currency"`
	Period            string  `json:"period"`
	BudgetedAmount    float64 `json:"budgeted_amount"`
	ThresholdAmount   float64 `json:"threshold_amount"`
	ThresholdType     string  `json:"threshold_type"`
}

// ShouldTrip решает, пора ли выключать стенд: расход дошёл до суммы бюджета.
// Уведомления о промежуточных порогах (50 %, 80 %) стенд не выключают — по ним
// приходят письма, а решение остаётся за автором.
func ShouldTrip(m Message) bool {
	return m.BudgetedAmount > 0 && m.Amount >= m.BudgetedAmount
}

// Switch удаляет шлюз стенда. Методы можно вызывать одновременно.
type Switch struct {
	gatewayID string
	client    *http.Client
	apiURL    string
	tokenURL  string
}

// Option меняет настройки. Нужны тестам: в бою хватает значений по умолчанию.
type Option func(*Switch)

// WithAPIURL задаёт адрес API Gateway.
func WithAPIURL(u string) Option { return func(s *Switch) { s.apiURL = u } }

// WithTokenURL задаёт адрес сервиса метаданных.
func WithTokenURL(u string) Option { return func(s *Switch) { s.tokenURL = u } }

// WithHTTPClient задаёт HTTP-клиент.
func WithHTTPClient(c *http.Client) Option { return func(s *Switch) { s.client = c } }

// New создаёт рубильник для шлюза gatewayID.
func New(gatewayID string, opts ...Option) *Switch {
	s := &Switch{
		gatewayID: gatewayID,
		client:    &http.Client{Timeout: requestTimeout},
		apiURL:    DefaultAPIURL,
		tokenURL:  DefaultTokenURL,
	}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// DeleteGateway удаляет шлюз. Уже удалённый шлюз — не ошибка: триггер может
// повторить вызов, а два порога могут сработать подряд.
func (s *Switch) DeleteGateway(ctx context.Context) error {
	token, err := s.iamToken(ctx)
	if err != nil {
		return err
	}
	endpoint := s.apiURL + "/apigateways/v1/apigateways/" + url.PathEscape(s.gatewayID)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return fmt.Errorf("delete gateway: new request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("delete gateway: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNotFound:
		return nil
	default:
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
		return fmt.Errorf("delete gateway: status %d: %s", resp.StatusCode, detail)
	}
}

// iamToken берёт IAM-токен сервисного аккаунта контейнера у сервиса метаданных.
// Рубильник срабатывает редко, поэтому токен не кешируется.
func (s *Switch) iamToken(ctx context.Context) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.tokenURL, nil)
	if err != nil {
		return "", fmt.Errorf("metadata token: new request: %w", err)
	}
	req.Header.Set("Metadata-Flavor", "Google")
	resp, err := s.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("metadata token: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("metadata token: status %d", resp.StatusCode)
	}
	var body struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxTokenBody)).Decode(&body); err != nil {
		return "", fmt.Errorf("metadata token: decode: %w", err)
	}
	if body.AccessToken == "" {
		return "", errors.New("metadata token: empty token")
	}
	return body.AccessToken, nil
}

// Handler принимает события триггера бюджета. Ответ 200 — событие обработано;
// 5xx — шлюз удалить не удалось, триггер повторит вызов.
func Handler(s *Switch) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var ev Event
		if err := json.NewDecoder(io.LimitReader(r.Body, maxEventBody)).Decode(&ev); err != nil {
			// Повтор не поможет: тело не разберётся и во второй раз.
			slog.Warn("killswitch: bad event", "error", err)
			http.Error(w, "bad event", http.StatusBadRequest)
			return
		}
		trip := false
		for _, m := range ev.Messages {
			slog.Info("killswitch: budget event",
				"budget_id", m.BudgetID, "amount", m.Amount, "budgeted_amount", m.BudgetedAmount,
				"threshold_amount", m.ThresholdAmount, "threshold_type", m.ThresholdType, "currency", m.Currency)
			if ShouldTrip(m) {
				trip = true
			}
		}
		if !trip {
			w.WriteHeader(http.StatusOK)
			return
		}
		if err := s.DeleteGateway(r.Context()); err != nil {
			slog.Error("killswitch: delete gateway failed", "gateway_id", s.gatewayID, "error", err)
			http.Error(w, "delete gateway failed", http.StatusBadGateway)
			return
		}
		slog.Warn("killswitch: gateway deleted", "gateway_id", s.gatewayID)
		w.WriteHeader(http.StatusOK)
	})
}
