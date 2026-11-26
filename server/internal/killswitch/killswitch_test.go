package killswitch

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestShouldTrip(t *testing.T) {
	cases := []struct {
		name string
		m    Message
		want bool
	}{
		{"порог 50 %", Message{Amount: 50, BudgetedAmount: 100, ThresholdAmount: 50}, false},
		{"порог 80 %", Message{Amount: 80.5, BudgetedAmount: 100, ThresholdAmount: 80}, false},
		{"ровно бюджет", Message{Amount: 100, BudgetedAmount: 100, ThresholdAmount: 100}, true},
		{"перерасход", Message{Amount: 130, BudgetedAmount: 100}, true},
		{"нет суммы бюджета", Message{Amount: 130}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ShouldTrip(c.m); got != c.want {
				t.Errorf("ShouldTrip(%+v) = %v, want %v", c.m, got, c.want)
			}
		})
	}
}

// cloud — подставные сервис метаданных и API Gateway.
type cloud struct {
	deletes    atomic.Int32
	deleteCode int
	lastPath   atomic.Value
	lastAuth   atomic.Value
}

func newCloud(t *testing.T, deleteCode int) (*cloud, *Switch) {
	t.Helper()
	c := &cloud{deleteCode: deleteCode}
	meta := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Metadata-Flavor") != "Google" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"access_token":"t1.test","expires_in":3600}`))
	}))
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		c.deletes.Add(1)
		c.lastPath.Store(r.URL.Path)
		c.lastAuth.Store(r.Header.Get("Authorization"))
		w.WriteHeader(c.deleteCode)
		_, _ = w.Write([]byte(`{"done":false}`))
	}))
	t.Cleanup(meta.Close)
	t.Cleanup(api.Close)
	return c, New("gw-1", WithAPIURL(api.URL), WithTokenURL(meta.URL))
}

func post(t *testing.T, h http.Handler, body string) int {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/", strings.NewReader(body)))
	return rec.Code
}

const (
	event80  = `{"messages":[{"budget_id":"b1","amount":80.5,"budgeted_amount":100,"threshold_amount":80,"threshold_type":"percent","currency":"RUB"}]}`
	event100 = `{"messages":[{"budget_id":"b1","amount":101,"budgeted_amount":100,"threshold_amount":100,"threshold_type":"percent","currency":"RUB"}]}`
)

func TestHandlerIntermediateThresholdKeepsGateway(t *testing.T) {
	c, s := newCloud(t, http.StatusOK)
	if code := post(t, Handler(s), event80); code != http.StatusOK {
		t.Fatalf("code = %d, want 200", code)
	}
	if n := c.deletes.Load(); n != 0 {
		t.Fatalf("шлюз удалялся %d раз на пороге 80 %%", n)
	}
}

func TestHandlerFullBudgetDeletesGateway(t *testing.T) {
	c, s := newCloud(t, http.StatusOK)
	if code := post(t, Handler(s), event100); code != http.StatusOK {
		t.Fatalf("code = %d, want 200", code)
	}
	if n := c.deletes.Load(); n != 1 {
		t.Fatalf("удалений шлюза: %d, want 1", n)
	}
	if p := c.lastPath.Load(); p != "/apigateways/v1/apigateways/gw-1" {
		t.Errorf("path = %v", p)
	}
	if a := c.lastAuth.Load(); a != "Bearer t1.test" {
		t.Errorf("Authorization = %v", a)
	}
}

func TestHandlerAlreadyDeletedIsOK(t *testing.T) {
	_, s := newCloud(t, http.StatusNotFound)
	if code := post(t, Handler(s), event100); code != http.StatusOK {
		t.Fatalf("code = %d, want 200: удалённый шлюз — не ошибка", code)
	}
}

func TestHandlerDeleteFailureAsksForRetry(t *testing.T) {
	_, s := newCloud(t, http.StatusForbidden)
	if code := post(t, Handler(s), event100); code < 500 {
		t.Fatalf("code = %d, want 5xx, чтобы триггер повторил вызов", code)
	}
}

func TestHandlerBadEvent(t *testing.T) {
	c, s := newCloud(t, http.StatusOK)
	if code := post(t, Handler(s), "not json"); code != http.StatusBadRequest {
		t.Fatalf("code = %d, want 400", code)
	}
	if c.deletes.Load() != 0 {
		t.Fatal("мусорное событие удалило шлюз")
	}
}

func TestHandlerRejectsGet(t *testing.T) {
	_, s := newCloud(t, http.StatusOK)
	rec := httptest.NewRecorder()
	Handler(s).ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("code = %d, want 405", rec.Code)
	}
}
