package ydb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	sdk "github.com/ydb-platform/ydb-go-sdk/v3"
	"github.com/ydb-platform/ydb-go-sdk/v3/query"

	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

var _ port.AuthStore = (*Store)(nil)
var _ port.AuthBatch = authTx{}

// AuthTransaction uses the query client's default SerializableReadWrite mode.
func (s *Store) AuthTransaction(ctx context.Context, fn func(context.Context, port.AuthTx) error) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return s.driver.Query().DoTx(ctx, func(ctx context.Context, tx query.TxActor) error {
		return fn(ctx, authTx{tx})
	})
}

type authTx struct{ query.TxActor }

const authKey = `DECLARE $kind AS Utf8;
DECLARE $id AS String;
`

func (tx authTx) Get(ctx context.Context, kind string, id []byte) ([]byte, error) {
	row, err := tx.QueryRow(ctx, authKey+`
SELECT payload FROM auth_records
WHERE kind = $kind AND record_id = $id AND (expires_at IS NULL OR expires_at > CurrentUtcTimestamp());`,
		query.WithParameters(sdk.ParamsBuilder().Param("$kind").Text(kind).Param("$id").Bytes(id).Build()))
	if errors.Is(err, query.ErrNoRows) {
		return nil, port.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read auth record: %w", err)
	}
	var data []byte
	if err := row.Scan(&data); err != nil {
		return nil, fmt.Errorf("scan auth record: %w", err)
	}
	return data, nil
}

func (tx authTx) GetMany(ctx context.Context, kind string, ids [][]byte) (map[string][]byte, error) {
	out := make(map[string][]byte, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	list := sdk.ParamsBuilder().Param("$kind").Text(kind).Param("$ids").BeginList()
	for _, id := range ids {
		list.Add().Bytes(id)
	}
	rs, err := tx.QueryResultSet(ctx, `DECLARE $kind AS Utf8;
DECLARE $ids AS List<String>;
SELECT record_id,payload FROM auth_records
WHERE kind=$kind AND record_id IN $ids AND (expires_at IS NULL OR expires_at>CurrentUtcTimestamp());`,
		query.WithParameters(list.EndList().Build()))
	if err != nil {
		return nil, err
	}
	defer func() { _ = rs.Close(ctx) }()
	for {
		row, err := rs.NextRow(ctx)
		if errors.Is(err, io.EOF) {
			return out, nil
		}
		if err != nil {
			return nil, err
		}
		var id, payload []byte
		if err := row.Scan(&id, &payload); err != nil {
			return nil, err
		}
		out[string(id)] = payload
	}
}

func (tx authTx) Put(ctx context.Context, kind string, id, payload []byte, expiresAt *time.Time) error {
	return tx.Exec(ctx, authKey+`
DECLARE $payload AS String;
DECLARE $expiry AS Timestamp?;
UPSERT INTO auth_records (kind, record_id, payload, expires_at) VALUES ($kind, $id, $payload, $expiry);`,
		query.WithParameters(sdk.ParamsBuilder().Param("$kind").Text(kind).Param("$id").Bytes(id).
			Param("$payload").Bytes(payload).Param("$expiry").BeginOptional().Timestamp(expiresAt).EndOptional().Build()))
}

func (tx authTx) Delete(ctx context.Context, kind string, id []byte) error {
	return tx.Exec(ctx, authKey+`DELETE FROM auth_records WHERE kind = $kind AND record_id = $id;`,
		query.WithParameters(sdk.ParamsBuilder().Param("$kind").Text(kind).Param("$id").Bytes(id).Build()))
}

func (tx authTx) List(ctx context.Context, kind string) ([]port.AuthRow, error) {
	rs, err := tx.QueryResultSet(ctx, `DECLARE $kind AS Utf8;
 SELECT record_id,payload FROM auth_records
 WHERE kind=$kind AND (expires_at IS NULL OR expires_at>CurrentUtcTimestamp())
 ORDER BY record_id DESC LIMIT 201;`, query.WithParameters(sdk.ParamsBuilder().Param("$kind").Text(kind).Build()))
	if err != nil {
		return nil, err
	}
	defer func() { _ = rs.Close(ctx) }()
	var rows []port.AuthRow
	for {
		row, err := rs.NextRow(ctx)
		if errors.Is(err, io.EOF) {
			return rows, nil
		}
		if err != nil {
			return nil, err
		}
		var entry port.AuthRow
		if err = row.Scan(&entry.ID, &entry.Payload); err != nil {
			return nil, err
		}
		rows = append(rows, entry)
	}
}
