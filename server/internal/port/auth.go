package port

import (
	"context"
	"time"
)

// AuthStore выполняет операции регистрации и сессии в сериализуемой транзакции.
// Повтор транзакции может повторно вызвать fn.
type AuthStore interface {
	AuthTransaction(ctx context.Context, fn func(context.Context, AuthTx) error) error
}

// AuthTx хранит непрозрачные записи авторизации, адресуемые по типу и ID.
type AuthTx interface {
	List(context.Context, string) ([]AuthRow, error)
	Get(ctx context.Context, kind string, id []byte) ([]byte, error)
	Put(ctx context.Context, kind string, id, payload []byte, expiresAt *time.Time) error
	Delete(ctx context.Context, kind string, id []byte) error
}

const AdminLimit = 200

type AuthRow struct{ ID, Payload []byte }

// AuthBatch reads existing, unexpired records by exact key in the current transaction.
type AuthBatch interface {
	GetMany(ctx context.Context, kind string, ids [][]byte) (map[string][]byte, error)
}
