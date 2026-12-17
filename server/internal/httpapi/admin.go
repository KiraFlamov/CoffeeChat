package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
)

func NewAdminHandler(auth *core.Auth, origin string) (string, http.Handler) {
	return "/admin-api", withOrigin(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if r.Method != http.MethodPost || err != nil || media != "application/json" {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		var req core.AdminRequest
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
		dec.DisallowUnknownFields()
		if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		result, err := auth.Admin(r.Context(), origin, req)
		if err != nil {
			code := http.StatusInternalServerError
			switch {
			case errors.Is(err, core.ErrAuthDenied):
				code = http.StatusForbidden
			case errors.Is(err, core.ErrAuthState):
				code = http.StatusConflict
			case errors.Is(err, core.ErrAuthInvalid):
				code = http.StatusBadRequest
			}
			http.Error(w, http.StatusText(code), code)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	}), origin)
}
