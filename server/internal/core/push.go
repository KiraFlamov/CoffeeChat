package core

import (
	"bytes"
	"context"
	"errors"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

func (a *Auth) notifyPeers(ctx context.Context, peers [][]byte, t port.Transport) {
	a.deliver(ctx, peers, t, nil)
}

// A nil envelope is a journal-only notification. Receipt replays have no peers.
func (a *Auth) deliver(parent context.Context, peers [][]byte, t port.Transport, e *v1.Envelope) {
	if len(peers) == 0 || len(peers) >= maxMembers || t == nil {
		return
	}
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	routes, err := authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) ([]route, error) {
		return activeRoutes(ctx, tx, peers)
	})
	if err != nil {
		return
	}
	data, err := proto.Marshal(&v1.ServerFrame{Payload: &v1.ServerFrame_JournalChanged{JournalChanged: &v1.JournalChanged{}}})
	if err != nil {
		return
	}
	byDevice := map[string]string{}
	for _, r := range routes {
		byDevice[string(r.device)] = r.conn
	}
	var wg sync.WaitGroup
	for _, peer := range peers {
		wg.Go(func() {
			if conn := byDevice[string(peer)]; conn != "" && !errors.Is(t.Send(ctx, conn, data), port.ErrGone) {
				return
			}
			if e != nil && a.pusher != nil && len(a.vapid) > 0 && ctx.Err() == nil {
				a.pushOffline(ctx, peer, e)
			}
		})
	}
	wg.Wait()
}

func (a *Auth) pushOffline(ctx context.Context, id []byte, e *v1.Envelope) {
	b, err := authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (binding, error) {
		b, err := authRead[binding](ctx, tx, "push-binding", id)
		if err != nil || !bytes.Equal(b.Key, a.vapid) || !port.ValidPushEndpoint(b.Endpoint) {
			return binding{}, err
		}
		if _, err = tx.Get(ctx, "device", id); err != nil {
			return binding{}, err
		}
		if _, err = tx.Get(ctx, "device", e.SenderDevice); err != nil {
			return binding{}, err
		}
		j, err := journalFor(ctx, tx, e.GroupId, id)
		if err != nil {
			return binding{}, err
		}
		// Every change of membership advances the epoch, including rejoining.
		epoch, peers, err := j.participants(id)
		if err != nil || epoch != e.Epoch {
			return binding{}, err
		}
		for _, peer := range peers {
			if bytes.Equal(e.SenderDevice, peer) {
				ok, err := claimActivity(ctx, tx, "push-gate", id, a.now(), 30*time.Second)
				if !ok || err != nil {
					return binding{}, err
				}
				return b, nil
			}
		}
		return binding{}, nil
	})
	if err != nil || len(b.ID) == 0 || ctx.Err() != nil {
		return
	}
	result, err := a.pusher.SendEmpty(ctx, port.PushTarget{Endpoint: b.Endpoint, P256dh: b.P256dh, Auth: b.Auth}, time.Minute)
	if err != nil || (result.Status != 404 && result.Status != 410 && result.Status != 429) {
		return
	}
	_ = a.store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		if result.Status != 429 {
			return removeSubscription(ctx, tx, id, b.ID)
		}
		if result.RetryAfter <= 0 {
			return nil
		}
		s, err := optionalRecord[activitySettings](ctx, tx, settingsKind, id)
		if err != nil || !bytes.Equal(s.Subscription, b.ID) {
			return err
		}
		// Retry-After starts at the response, not at the earlier gate claim.
		// A short delay must never shorten the existing per-device gate.
		until := a.now().Add(min(result.RetryAfter, time.Hour))
		current, err := authRead[time.Time](ctx, tx, "push-gate", id)
		if err != nil && !errors.Is(err, port.ErrNotFound) {
			return err
		}
		if !until.After(current) {
			return nil
		}
		return authWrite(ctx, tx, "push-gate", id, until, &until)
	})
}
