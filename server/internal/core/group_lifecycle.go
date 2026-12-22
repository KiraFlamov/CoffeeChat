package core

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"errors"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

// Bind consent to one enrollment in one room, even across intervening rotations.
func (a *Auth) validLeave(r *v1.RequestLeaveRequest, key []byte) bool {
	if len(key) != ed25519.PublicKeySize || len(r.GetGroupId()) != authIDSize || len(r.GetDeviceId()) != authIDSize || len(r.GetJoinId()) != authIDSize || len(r.GetRequestId()) != authIDSize {
		return false
	}
	return ed25519.Verify(key, a.signedBytes("coffeechat/leave/v1", r.GroupId, r.DeviceId, r.JoinId, r.RequestId), r.Signature)
}

func (a *Auth) RequestLeave(ctx context.Context, token []byte, r *v1.RequestLeaveRequest, transport port.Transport) (*v1.RequestLeaveResponse, error) {
	if len(r.GetGroupId()) != authIDSize || len(r.GetJoinId()) != authIDSize || len(r.GetRequestId()) != authIDSize || len(r.GetDeviceId()) != authIDSize || len(r.GetSignature()) != ed25519.SignatureSize || len(r.ProtoReflect().GetUnknown()) > 0 {
		return nil, ErrAuthInvalid
	}
	var peers [][]byte
	result, err := authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.RequestLeaveResponse, error) {
		peers = nil
		if !bytes.Equal(id, r.DeviceId) {
			return nil, ErrAuthDenied
		}
		// Several devices may have the same join ID following Create.
		key := bytes.Join([][]byte{r.GroupId, id, r.JoinId, r.RequestId}, nil)
		prev, err := optionalRecord[*v1.RequestLeaveRequest](ctx, tx, "room-leave", key)
		if err != nil {
			return nil, err
		}
		if prev != nil {
			if !proto.Equal(prev, r) {
				return nil, ErrAuthState
			}
			return &v1.RequestLeaveResponse{Pending: true}, nil
		}
		g, err := authRead[room](ctx, tx, groupKind, r.GroupId)
		if err != nil {
			return nil, err
		}
		member, err := g.active(id)
		if err != nil || !bytes.Equal(member.JoinID, r.JoinId) {
			return nil, ErrAuthDenied
		}
		if bytes.Equal(g.Owner, id) {
			return nil, ErrAuthState
		}
		d, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", id)
		if err != nil {
			return nil, err
		}
		if !a.validLeave(r, d.GetBinding().GetLoginKey()) {
			return nil, ErrAuthDenied
		}
		member.Pending = true
		member.Leave = r
		for i, m := range g.Members {
			if bytes.Equal(m.Device, id) {
				g.Members[i] = member
			} else if !m.Pending {
				peers = append(peers, m.Device)
			}
		}
		if err = dropWelcome(ctx, tx, id, r.GroupId, r.JoinId); err != nil {
			return nil, err
		}
		if err = authWrite(ctx, tx, intervalKind, intervalKey(r.GroupId, id, r.JoinId), member, nil); err != nil {
			return nil, err
		}
		if err = authWrite(ctx, tx, groupKind, r.GroupId, g, nil); err != nil {
			return nil, err
		}
		return &v1.RequestLeaveResponse{Pending: true}, authWrite(ctx, tx, "room-leave", key, r, nil)
	})
	if err == nil {
		a.notifyPeers(ctx, peers, transport)
	}
	return result, err
}

func (a *Auth) CloseGroup(ctx context.Context, token []byte, r *v1.CloseGroupRequest) (*v1.CloseGroupResponse, error) {
	if len(r.GetGroupId()) != authIDSize || len(r.GetRequestId()) != authIDSize || r.GetExpectedEpoch() == 0 {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.CloseGroupResponse, error) {
		g, err := authRead[room](ctx, tx, groupKind, r.GroupId)
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(g.Owner, id) {
			return nil, ErrAuthDenied
		}
		if len(g.ClosedByRequest) > 0 {
			if !bytes.Equal(g.ClosedByRequest, r.RequestId) || r.ExpectedEpoch != g.Epoch {
				return nil, ErrAuthState
			}
			return &v1.CloseGroupResponse{}, nil
		}
		if r.ExpectedEpoch != g.Epoch {
			return nil, &EpochConflict{Current: g.Epoch}
		}
		m, err := g.active(id)
		if err != nil || len(g.Members) != 1 {
			return nil, ErrAuthState
		}
		m.LeaveSeq = g.NextSeq
		if err = saveInterval(ctx, tx, r.GroupId, m); err != nil {
			return nil, err
		}
		if err = dropWelcome(ctx, tx, id, r.GroupId, m.JoinID); err != nil {
			return nil, err
		}
		// Retain a tombstone so neither a direct chat nor another group can reuse this ID.
		g.Members = nil
		g.ClosedByRequest = r.RequestId
		return &v1.CloseGroupResponse{}, authWrite(ctx, tx, groupKind, r.GroupId, g, nil)
	})
}

// A block moves the device out of "device" in the admin transaction. Read
// the same record inside the room transaction to serialize with block/restore.
func unavailable(ctx context.Context, tx port.AuthTx, m membership) (bool, error) {
	if m.Pending {
		return true, nil
	}
	_, err := tx.Get(ctx, "device", m.Device)
	if errors.Is(err, port.ErrNotFound) {
		return true, nil
	}
	return false, err
}

func clearGroupInbox(ctx context.Context, tx port.AuthTx, id []byte) error {
	items, err := optionalRecord[[]inboxItem](ctx, tx, inboxKind, id)
	if err != nil {
		return err
	}
	for _, item := range items {
		if err := dropWelcome(ctx, tx, id, item.Group, item.Commit); err != nil {
			return err
		}
	}
	return nil
}
