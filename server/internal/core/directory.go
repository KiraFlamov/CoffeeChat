package core

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

// Каталог и почтовый ящик ограничены размером одной записи на устройство.
// Проверка сессии, выделение пакета и изменения ящика используют тот же SerializableRW.
const (
	maxPool    = 20
	maxWelcome = 16 << 10
	maxMailbox = 20
	maxLife    = 16 * 24 * time.Hour
)

type packagePool struct {
	Available []*v1.PublicKeyPackage
	Used      map[string]int64
}
type reservation struct {
	Recipient []byte
	Package   *v1.PublicKeyPackage
	Group     []byte
}
type directGroup struct {
	Sender, Recipient, Commit, Digest []byte
	Epoch, NextSeq                    uint64
}
type mailbox struct{ Items []*v1.PendingWelcome }

func authorized[T any](ctx context.Context, a *Auth, token []byte, fn func(context.Context, port.AuthTx, []byte) (T, error)) (T, error) {
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (T, error) {
		var zero T
		session, err := activeSession(ctx, tx, authHash(token))
		if err != nil {
			return zero, err
		}
		return fn(ctx, tx, session.Device)
	})
}
func optionalRecord[T any](ctx context.Context, tx port.AuthTx, kind string, id []byte) (T, error) {
	v, err := authRead[T](ctx, tx, kind, id)
	if errors.Is(err, port.ErrNotFound) {
		return v, nil
	}
	return v, err
}
func (a *Auth) PublishKeyPackages(ctx context.Context, token []byte, r *v1.PublishKeyPackagesRequest) (*v1.PublishKeyPackagesResponse, error) {
	if len(r.GetPackages()) > maxPool {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.PublishKeyPackagesResponse, error) {
		pool, err := optionalRecord[packagePool](ctx, tx, "mls-pool", id)
		if err != nil {
			return nil, err
		}
		now := a.now()
		if pool.Used == nil {
			pool.Used = map[string]int64{}
		}
		for ref, until := range pool.Used {
			if until <= now.Unix() {
				delete(pool.Used, ref)
			}
		}
		active := make([]*v1.PublicKeyPackage, 0, maxPool)
		seen := map[string]*v1.PublicKeyPackage{}
		for _, p := range pool.Available {
			if p.ExpiresUnix > now.Unix() {
				active = append(active, p)
				seen[string(p.PackageRef)] = p
			}
		}
		for _, p := range r.GetPackages() {
			if len(p.GetPackageRef()) != 32 || len(p.GetData()) == 0 || len(p.GetData()) > 4096 || p.ExpiresUnix <= now.Unix() || p.ExpiresUnix > now.Add(maxLife).Unix() {
				return nil, ErrAuthInvalid
			}
			k := string(p.PackageRef)
			if other := seen[k]; other != nil {
				if !proto.Equal(p, other) {
					return nil, ErrAuthState
				}
				continue
			}
			if _, ok := pool.Used[refKey(p.PackageRef)]; ok {
				continue
			}
			seen[k] = p
			active = append(active, p)
		}
		if len(active) > maxPool || len(pool.Used) > 512 {
			return nil, ErrAuthState
		}
		pool.Available = active
		if len(r.GetPackages()) > 0 {
			expiry := now.Add(maxLife)
			if err = authWrite(ctx, tx, "mls-pool", id, pool, &expiry); err != nil {
				return nil, err
			}
		}
		return &v1.PublishKeyPackagesResponse{Available: uint32(len(active))}, nil //nolint:gosec // len(active) не больше maxPool
	})
}

func refKey(ref []byte) string                    { return hex.EncodeToString(ref) }
func reservationID(sender, request []byte) []byte { return bytes.Join([][]byte{sender, request}, nil) }

func (a *Auth) ClaimKeyPackage(ctx context.Context, token []byte, r *v1.ClaimKeyPackageRequest) (*v1.ClaimKeyPackageResponse, error) {
	if len(r.GetRecipientId()) != 16 || len(r.GetRequestId()) != 16 {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.ClaimKeyPackageResponse, error) {
		if bytes.Equal(id, r.RecipientId) {
			return nil, ErrAuthInvalid
		}
		device, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", r.RecipientId)
		if errors.Is(err, port.ErrNotFound) {
			return nil, ErrAuthState
		}
		if err != nil {
			return nil, err
		}
		key := reservationID(id, r.RequestId)
		previous, err := optionalRecord[reservation](ctx, tx, "mls-claim", key)
		if err != nil {
			return nil, err
		}
		if previous.Package != nil {
			if !bytes.Equal(previous.Recipient, r.RecipientId) {
				return nil, ErrAuthState
			}
			return &v1.ClaimKeyPackageResponse{Device: device, KeyPackage: previous.Package}, nil
		}
		pool, err := optionalRecord[packagePool](ctx, tx, "mls-pool", r.RecipientId)
		if err != nil {
			return nil, err
		}
		now := a.now()
		for i, p := range pool.Available {
			if p.ExpiresUnix <= now.Unix() {
				continue
			}
			pool.Available = pool.Available[i+1:]
			if pool.Used == nil {
				pool.Used = map[string]int64{}
			}
			pool.Used[refKey(p.PackageRef)] = now.Add(maxLife).Unix()
			expiry := now.Add(maxLife)
			if err = authWrite(ctx, tx, "mls-pool", r.RecipientId, pool, &expiry); err != nil {
				return nil, err
			}
			until := time.Unix(p.ExpiresUnix, 0)
			if err = authWrite(ctx, tx, "mls-claim", key, reservation{Recipient: r.RecipientId, Package: p}, &until); err != nil {
				return nil, err
			}
			return &v1.ClaimKeyPackageResponse{Device: device, KeyPackage: p}, nil
		}
		return nil, ErrAuthState
	})
}

func (a *Auth) CreateDirectChat(ctx context.Context, token []byte, r *v1.CreateDirectChatRequest) (*v1.CreateDirectChatResponse, error) {
	if len(r.GetGroupId()) != 16 || len(r.GetRecipientId()) != 16 || len(r.GetPackageRef()) != 32 || len(r.GetRequestId()) != 16 || len(r.GetCommit()) == 0 || len(r.GetCommit()) > maxWelcome || len(r.GetWelcome()) == 0 || len(r.GetWelcome()) > maxWelcome {
		return nil, ErrAuthInvalid
	}
	raw, err := proto.MarshalOptions{Deterministic: true}.Marshal(r)
	if err != nil {
		return nil, err
	}
	hash := authHash(raw)
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.CreateDirectChatResponse, error) {
		prior, err := optionalRecord[directGroup](ctx, tx, "mls-group", r.GroupId)
		if err != nil {
			return nil, err
		}
		if len(prior.Digest) > 0 {
			if !bytes.Equal(prior.Sender, id) || !bytes.Equal(prior.Digest, hash) {
				return nil, ErrAuthState
			}
			return &v1.CreateDirectChatResponse{}, nil
		}
		if err := requireUnused(ctx, tx, groupKind, r.GroupId); err != nil {
			return nil, err
		}
		key := reservationID(id, r.RequestId)
		claim, err := optionalRecord[reservation](ctx, tx, "mls-claim", key)
		if err != nil {
			return nil, err
		}
		if claim.Package == nil || len(claim.Group) != 0 || !bytes.Equal(claim.Recipient, r.RecipientId) || !bytes.Equal(claim.Package.PackageRef, r.PackageRef) || claim.Package.ExpiresUnix <= a.now().Unix() {
			return nil, ErrAuthState
		}
		if _, err = tx.Get(ctx, "device", r.RecipientId); err != nil {
			return nil, err
		}
		sender, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", id)
		if err != nil {
			return nil, err
		}
		box, err := optionalRecord[mailbox](ctx, tx, "mls-inbox", r.RecipientId)
		if err != nil {
			return nil, err
		}
		if len(box.Items) >= maxMailbox {
			return nil, ErrAuthState
		}
		box.Items = append(box.Items, &v1.PendingWelcome{GroupId: r.GroupId, PackageRef: r.PackageRef, Welcome: r.Welcome, Sender: sender})
		claim.Group = r.GroupId
		until := time.Unix(claim.Package.ExpiresUnix, 0)
		if err = authWrite(ctx, tx, "mls-claim", key, claim, &until); err != nil {
			return nil, err
		}
		if err = authWrite(ctx, tx, "mls-inbox", r.RecipientId, box, nil); err != nil {
			return nil, err
		}
		group := directGroup{Sender: id, Recipient: r.RecipientId, Commit: r.Commit, Digest: hash, Epoch: 1, NextSeq: 2}
		if err = authWrite(ctx, tx, "mls-group", r.GroupId, group, nil); err != nil {
			return nil, err
		}
		return &v1.CreateDirectChatResponse{}, nil
	})
}

func (a *Auth) ReadWelcomes(ctx context.Context, token []byte) (*v1.ReadWelcomesResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.ReadWelcomesResponse, error) {
		box, err := optionalRecord[mailbox](ctx, tx, "mls-inbox", id)
		return &v1.ReadWelcomesResponse{Items: box.Items}, err
	})
}
func (a *Auth) AckWelcome(ctx context.Context, token []byte, r *v1.AckWelcomeRequest) (*v1.AckWelcomeResponse, error) {
	if len(r.GetGroupId()) != 16 {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.AckWelcomeResponse, error) {
		box, err := optionalRecord[mailbox](ctx, tx, "mls-inbox", id)
		if err != nil {
			return nil, err
		}
		for i, item := range box.Items {
			if !bytes.Equal(item.GroupId, r.GroupId) {
				continue
			}
			box.Items = append(box.Items[:i], box.Items[i+1:]...)
			if len(box.Items) == 0 {
				err = tx.Delete(ctx, "mls-inbox", id)
			} else {
				err = authWrite(ctx, tx, "mls-inbox", id, box, nil)
			}
			if err != nil {
				return nil, err
			}
			break
		}
		return &v1.AckWelcomeResponse{}, nil
	})
}
