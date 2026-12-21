package ydb_test

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/storetest"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/store/ydb"
)

// openTestStore подключается к базе из переменной YDB_DSN и применяет миграции.
// Без переменной тесты пропускаются: им нужна запущенная база (task test:store).
func openTestStore(t *testing.T) *ydb.Store {
	t.Helper()
	dsn := os.Getenv("YDB_DSN")
	if dsn == "" {
		t.Skip("YDB_DSN не задана: тесты адаптера YDB пропущены. Запуск с базой: task test:store")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	store, err := ydb.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := store.Close(ctx); err != nil {
			t.Errorf("Close: %v", err)
		}
	})
	if _, err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return store
}

func TestStoreContract(t *testing.T) {
	storetest.RunStoreContract(t, func(t *testing.T) port.Store {
		return openTestStore(t)
	})
}

func TestAuthBatch(t *testing.T) {
	store := openTestStore(t)
	ctx := t.Context()
	const kind = "test-auth-batch"
	past := time.Now().Add(-time.Hour)
	keys := [][]byte{{1}, {2}, {3}, {4}, {1}}
	err := store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		for i, key := range keys[:3] {
			var expiry *time.Time
			if i == 1 {
				expiry = &past
			}
			if err := tx.Put(ctx, kind, key, key, expiry); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	err = store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		batch, ok := tx.(port.AuthBatch)
		if !ok {
			return errors.New("batch reads not supported")
		}
		rows, err := batch.GetMany(ctx, kind, keys)
		if err != nil {
			return err
		}
		if len(rows) != 2 || string(rows["\x01"]) != "\x01" || string(rows["\x03"]) != "\x03" {
			return errors.New("incorrect batch or expired record returned")
		}
		for _, key := range keys[:3] {
			if err := tx.Delete(ctx, kind, key); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestMigrateIsIdempotent(t *testing.T) {
	store := openTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	first, err := store.Migrate(ctx)
	if err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	second, err := store.Migrate(ctx)
	if err != nil {
		t.Fatalf("повторный Migrate: %v", err)
	}
	if first < 1 || first != second {
		t.Errorf("версии схемы: %d и %d, ожидались одинаковые и не меньше 1", first, second)
	}
}
