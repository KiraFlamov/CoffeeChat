package httpapi_test

import (
	"context"
	"crypto/ed25519"
	"errors"
	"testing"
	"time"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/core"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/httpapi"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type missingChatStore struct{}

func (missingChatStore) AuthTransaction(context.Context, func(context.Context, port.AuthTx) error) error {
	return core.ErrAuthDenied
}

func FuzzAuthenticateChatFrame(f *testing.F) {
	auth, err := core.NewAuth(missingChatStore{}, make([]byte, ed25519.PublicKeySize), time.Now)
	if err != nil {
		f.Fatal(err)
	}
	f.Add([]byte{})
	f.Add([]byte{10, 0})
	f.Add(append([]byte{18, 34, 10, 32}, make([]byte, 32)...))
	f.Add(make([]byte, httpapi.ChatFrameSize+1))
	f.Fuzz(func(t *testing.T, data []byte) {
		reply, err := httpapi.AuthenticateChatFrame(t.Context(), auth, "test", data)
		if len(reply) != 0 || (!errors.Is(err, core.ErrAuthInvalid) && !errors.Is(err, core.ErrAuthDenied)) {
			t.Fatalf("unexpected authentication result: %v", err)
		}
		if len(data) > httpapi.ChatFrameSize && !errors.Is(err, core.ErrAuthInvalid) {
			t.Fatal("oversized frame reached storage")
		}
	})
}
