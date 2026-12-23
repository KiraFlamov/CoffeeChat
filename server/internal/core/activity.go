package core

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"encoding/json"
	"errors"
	"sync"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
	"google.golang.org/protobuf/proto"
)

const settingsKind = "activity-settings"

type activitySettings struct {
	Revision                      uint64
	Online, Typing                bool
	Subscription, Request, Digest []byte
}
type binding struct {
	ID, Key, P256dh, Auth []byte
	Endpoint              string
}
type endpointOwner struct{ Device, Subscription []byte }

// EnablePush is called once at startup, before any requests are served.
func (a *Auth) EnablePush(sender port.Pusher, public []byte) {
	a.pusher = sender
	a.vapid = bytes.Clone(public)
}

func (a *Auth) ReadSettings(ctx context.Context, token []byte) (*v1.ReadSettingsResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.ReadSettingsResponse, error) {
		s, err := optionalRecord[activitySettings](ctx, tx, settingsKind, id)
		if err != nil {
			return nil, err
		}
		return &v1.ReadSettingsResponse{
			Revision: s.Revision, ShowOnline: s.Online, ShowTyping: s.Typing,
			SubscriptionId: s.Subscription, ApplicationServerKey: bytes.Clone(a.vapid),
			OnlineAvailable: a.online, TypingAvailable: a.typing,
		}, nil
	})
}

func unlink(ctx context.Context, tx port.AuthTx, id, sub []byte) error {
	if len(sub) == 0 {
		return nil
	}
	b, err := authRead[binding](ctx, tx, "push-binding", id)
	if err != nil {
		return err
	}
	if !bytes.Equal(b.ID, sub) {
		return ErrAuthState
	}
	key := authHash([]byte(b.Endpoint))
	owner, err := authRead[endpointOwner](ctx, tx, "push-owner", key)
	if err != nil {
		return err
	}
	if !bytes.Equal(owner.Device, id) || !bytes.Equal(owner.Subscription, sub) {
		return ErrAuthState
	}
	if err = tx.Delete(ctx, "push-owner", key); err != nil {
		return err
	}
	return tx.Delete(ctx, "push-binding", id)
}

// Only an administrative revocation may remove a binding without its exact ID.
func removeSubscription(ctx context.Context, tx port.AuthTx, id, expected []byte) error {
	s, err := optionalRecord[activitySettings](ctx, tx, settingsKind, id)
	if err != nil || len(s.Subscription) == 0 || expected != nil && !bytes.Equal(s.Subscription, expected) {
		return err
	}
	if err = unlink(ctx, tx, id, s.Subscription); err != nil {
		return err
	}
	s.Subscription = nil
	s.Revision++
	return authWrite(ctx, tx, settingsKind, id, s, nil)
}

func clearActivity(ctx context.Context, tx port.AuthTx, id []byte) error {
	s, err := optionalRecord[activitySettings](ctx, tx, settingsKind, id)
	if err != nil {
		return err
	}
	if err = unlink(ctx, tx, id, s.Subscription); err != nil {
		return err
	}
	for _, kind := range []string{settingsKind, "typing-gate", "push-gate", "online-gate"} {
		if err = tx.Delete(ctx, kind, id); err != nil {
			return err
		}
	}
	return nil
}

func (a *Auth) UpdateSettings(ctx context.Context, token []byte, r *v1.UpdateSettingsRequest) (*v1.UpdateSettingsResponse, error) {
	if len(r.GetRequestId()) != authIDSize || (r.Subscription == nil && r.ShowOnline == nil && r.ShowTyping == nil) {
		return nil, ErrAuthInvalid
	}
	raw, err := proto.MarshalOptions{Deterministic: true}.Marshal(r)
	if err != nil {
		return nil, ErrAuthInvalid
	}
	digest := authHash(raw)
	sub := authRandom(authIDSize)
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.UpdateSettingsResponse, error) {
		s, err := optionalRecord[activitySettings](ctx, tx, settingsKind, id)
		if err != nil {
			return nil, err
		}
		result := func() *v1.UpdateSettingsResponse {
			return &v1.UpdateSettingsResponse{Revision: s.Revision, SubscriptionId: s.Subscription}
		}
		if bytes.Equal(s.Request, r.RequestId) {
			if !bytes.Equal(s.Digest, digest) {
				return nil, ErrAuthInvalid
			}
			return result(), nil
		}
		if r.Revision != s.Revision {
			return nil, ErrAuthState
		}
		switch op := r.Subscription.(type) {
		case *v1.UpdateSettingsRequest_Bind:
			b := op.Bind
			if len(a.vapid) == 0 {
				return nil, ErrAuthState
			}
			if !port.ValidPushEndpoint(b.GetEndpoint()) || len(b.Auth) != 16 {
				return nil, ErrAuthInvalid
			}
			if _, err := ecdh.P256().NewPublicKey(b.P256Dh); err != nil {
				return nil, ErrAuthInvalid
			}
			key := authHash([]byte(b.Endpoint))
			owner, err := optionalRecord[endpointOwner](ctx, tx, "push-owner", key)
			if err != nil {
				return nil, err
			}
			if len(owner.Device) > 0 && (!bytes.Equal(owner.Device, id) || !bytes.Equal(owner.Subscription, s.Subscription)) {
				return nil, ErrAuthState
			}
			if err = unlink(ctx, tx, id, s.Subscription); err != nil {
				return nil, err
			}
			if err = authWrite(ctx, tx, "push-binding", id, binding{sub, a.vapid, b.P256Dh, b.Auth, b.Endpoint}, nil); err != nil {
				return nil, err
			}
			if err = authWrite(ctx, tx, "push-owner", key, endpointOwner{id, sub}, nil); err != nil {
				return nil, err
			}
			s.Subscription = sub
		case *v1.UpdateSettingsRequest_UnbindId:
			if len(op.UnbindId) != authIDSize || !bytes.Equal(s.Subscription, op.UnbindId) {
				return nil, ErrAuthState
			}
			if err = unlink(ctx, tx, id, s.Subscription); err != nil {
				return nil, err
			}
			s.Subscription = nil
		}
		if r.ShowOnline != nil {
			s.Online = *r.ShowOnline
		}
		if r.ShowTyping != nil {
			s.Typing = *r.ShowTyping
		}
		s.Revision++
		s.Request, s.Digest = r.RequestId, digest
		return result(), authWrite(ctx, tx, settingsKind, id, s, nil)
	})
}

func claimActivity(ctx context.Context, tx port.AuthTx, kind string, id []byte, now time.Time, ttl time.Duration) (bool, error) {
	until, err := authRead[time.Time](ctx, tx, kind, id)
	if err != nil && !errors.Is(err, port.ErrNotFound) {
		return false, err
	}
	if now.Before(until) {
		return false, nil
	}
	until = now.Add(ttl)
	return true, authWrite(ctx, tx, kind, id, until, &until)
}

func (j journalAccess) participants(id []byte) (uint64, [][]byte, error) {
	if g := j.direct; g != nil {
		peer := g.Sender
		if bytes.Equal(peer, id) {
			peer = g.Recipient
		}
		return g.Epoch, [][]byte{peer}, nil
	}
	var peers [][]byte
	for _, m := range j.room.Members {
		if m.Pending || m.Leave != nil || m.LeaveSeq != 0 {
			return 0, nil, ErrAuthState
		}
		if !bytes.Equal(m.Device, id) {
			peers = append(peers, m.Device)
		}
	}
	return j.room.Epoch, peers, nil
}

func (a *Auth) snapshot(ctx context.Context, tx port.AuthTx, id, group []byte, j journalAccess) (*v1.OnlineSnapshot, error) {
	epoch, peers, err := j.participants(id)
	// Membership transitions suppress presence without interrupting journal sync.
	if errors.Is(err, ErrAuthState) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ok, err := claimActivity(ctx, tx, "online-gate", id, a.now(), 180*time.Second)
	if err != nil || !ok {
		return nil, err
	}
	routes, err := activeRoutes(ctx, tx, peers)
	if err != nil {
		return nil, err
	}
	settings, err := readMany(ctx, tx, settingsKind, peers)
	if err != nil {
		return nil, err
	}
	out := &v1.OnlineSnapshot{GroupId: group, Epoch: epoch}
	for _, route := range routes {
		var s activitySettings
		if json.Unmarshal(settings[string(route.device)], &s) == nil && s.Online {
			out.DeviceIds = append(out.DeviceIds, route.device)
		}
	}
	return out, nil
}

func (a *Auth) SetTyping(ctx context.Context, token []byte, r *v1.SetTypingRequest, t port.Transport) (*v1.SetTypingResponse, error) {
	if !a.typing || t == nil {
		return nil, ErrAuthState
	}
	if len(r.GetGroupId()) != authIDSize {
		return nil, ErrAuthInvalid
	}
	type hint struct {
		routes []route
		data   []byte
	}
	h, err := authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (hint, error) {
		s, err := optionalRecord[activitySettings](ctx, tx, settingsKind, id)
		if err != nil {
			return hint{}, err
		}
		if !s.Typing {
			return hint{}, ErrAuthState
		}
		now := a.now()
		j, err := journalFor(ctx, tx, r.GroupId, id)
		if err != nil {
			return hint{}, err
		}
		epoch, peers, err := j.participants(id)
		if err != nil || !bytes.Equal(j.join, r.JoinId) || epoch != r.Epoch {
			return hint{}, ErrAuthState
		}
		ok, err := claimActivity(ctx, tx, "typing-gate", id, now, 5*time.Second)
		if !ok || err != nil {
			return hint{}, err
		}
		routes, err := activeRoutes(ctx, tx, peers)
		if err != nil {
			return hint{}, err
		}
		data, err := proto.Marshal(&v1.ServerFrame{Payload: &v1.ServerFrame_TypingHint{TypingHint: &v1.TypingHint{GroupId: r.GroupId, SenderDevice: id, Epoch: epoch, ExpiresUnixMs: now.Add(6 * time.Second).UnixMilli()}}})
		return hint{routes, data}, err
	})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for _, route := range h.routes {
		if route.typing {
			wg.Go(func() { _ = t.Send(ctx, route.conn, h.data) })
		}
	}
	wg.Wait()
	return &v1.SetTypingResponse{}, nil
}
