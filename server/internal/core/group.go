package core

import (
	"bytes"
	"context"
	"errors"
	"math"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

const eventKind = "room-version"

var ErrGroupUnavailable = errors.New("group unavailable")

func (a *Auth) EnableChatEvents(ctx context.Context, token []byte, r *v1.EnableChatEventsRequest) (*v1.EnableChatEventsResponse, error) {
	if r.GetVersion() != 2 {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.EnableChatEventsResponse, error) {
		return &v1.EnableChatEventsResponse{Version: 2}, authWrite(ctx, tx, eventKind, id, uint32(2), nil)
	})
}

func (a *Auth) GetGroupState(ctx context.Context, token []byte, r *v1.GetGroupStateRequest) (*v1.GetGroupStateResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.GetGroupStateResponse, error) {
		access, err := journalFor(ctx, tx, r.GetGroupId(), id)
		// Only a valid session can conclude that its group is inaccessible.
		if errors.Is(err, ErrAuthDenied) || errors.Is(err, port.ErrNotFound) {
			return nil, ErrGroupUnavailable
		}
		if err != nil {
			return nil, err
		}
		out := &v1.GetGroupStateResponse{JoinId: access.join, JoinSeq: access.floor, LastSeq: access.next - 1, EventVersion: 2}
		if d := access.direct; d != nil {
			out.Epoch = d.Epoch
			for _, device := range [][]byte{d.Sender, d.Recipient} {
				version, err := optionalRecord[uint32](ctx, tx, eventKind, device)
				if err != nil {
					return nil, err
				}
				if version != 2 {
					out.EventVersion = 1
				}
			}
			return out, nil
		}
		g := access.room
		out.OwnerDevice = g.Owner
		out.Epoch = g.Epoch
		for _, m := range g.Members {
			d, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", m.Device)
			if err != nil && !errors.Is(err, port.ErrNotFound) {
				return nil, err
			}
			if m.Pending || d == nil {
				out.PendingRemovals = append(out.PendingRemovals, m.Device)
				if m.Leave != nil {
					out.PendingLeaves = append(out.PendingLeaves, m.Leave)
				}
				continue
			}
			out.Devices = append(out.Devices, d)
		}
		return out, nil
	})
}

type groupReceipt struct {
	Sender, Digest []byte
	Seq, Epoch     uint64
}

func (a *Auth) CommitGroup(ctx context.Context, token []byte, r *v1.CommitGroupRequest, transport port.Transport) (*v1.CommitGroupResponse, error) {
	e := r.GetEnvelope()
	if len(e.GetGroupId()) != 16 || len(e.GetMessageId()) != 16 || len(e.GetSenderDevice()) != 16 || e.Kind != v1.EntryKind_ENTRY_KIND_COMMIT || len(e.MlsMessage) == 0 || len(e.MlsMessage) > maxWelcome || len(r.Context) > maxWelcome || len(r.Welcome) > maxWelcome {
		return nil, ErrAuthInvalid
	}
	var c v1.GroupCommitContext
	var change v1.GroupChange
	if proto.Unmarshal(r.Context, &c) != nil || !bytes.Equal(c.MessageId, e.MessageId) || proto.Unmarshal(c.Change, &change) != nil {
		return nil, ErrAuthInvalid
	}
	if err := validateChange(r, &c, &change); err != nil {
		return nil, err
	}
	raw, err := proto.MarshalOptions{Deterministic: true}.Marshal(r)
	if err != nil {
		return nil, err
	}
	digest := authHash(raw)
	var peers [][]byte
	response, err := authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.CommitGroupResponse, error) {
		peers = nil
		if !bytes.Equal(id, e.SenderDevice) {
			return nil, ErrAuthDenied
		}
		g := room{Owner: id, NextSeq: 1}
		creating := change.Action == v1.GroupAction_GROUP_ACTION_CREATE
		if !creating {
			current, err := authRead[room](ctx, tx, groupKind, e.GroupId)
			if err != nil {
				return nil, err
			}
			if _, err := current.active(id); err != nil {
				return nil, err
			}
			g = current
		}
		key := bytes.Join([][]byte{e.GroupId, e.MessageId}, nil)
		prev, err := optionalRecord[groupReceipt](ctx, tx, "room-receipt", key)
		if err != nil {
			return nil, err
		}
		ack := &v1.CommitGroupResponse{Ack: &v1.SendAck{GroupId: e.GroupId, MessageId: e.MessageId}}
		if prev.Seq != 0 {
			if !bytes.Equal(prev.Sender, id) || !bytes.Equal(prev.Digest, digest) {
				return nil, ErrAuthState
			}
			ack.Ack.Seq, ack.EpochAfter = prev.Seq, prev.Epoch
			return ack, nil
		}
		if creating {
			for _, kind := range []string{"mls-group", groupKind} {
				if err := requireUnused(ctx, tx, kind, e.GroupId); err != nil {
					return nil, err
				}
			}
		}
		if e.Epoch != g.Epoch {
			return nil, &EpochConflict{Current: g.Epoch}
		}
		if g.Epoch >= math.MaxInt64 || g.NextSeq >= math.MaxInt64 {
			return nil, ErrAuthState
		}
		ack.Ack.Seq = g.NextSeq
		ack.EpochAfter = g.Epoch + 1
		if err := a.applyChange(ctx, tx, &g, r, &c, &change); err != nil {
			return nil, err
		}
		g.NextSeq++
		g.Epoch++
		data, err := proto.Marshal(e)
		if err != nil {
			return nil, err
		}
		if err = tx.Put(ctx, entryKind, entryKey(e.GroupId, ack.Ack.Seq), data, nil); err != nil {
			return nil, err
		}
		if err = tx.Put(ctx, "room-context", entryKey(e.GroupId, ack.Ack.Seq), r.Context, nil); err != nil {
			return nil, err
		}
		if err = authWrite(ctx, tx, groupKind, e.GroupId, g, nil); err != nil {
			return nil, err
		}
		for _, m := range g.Members {
			if !m.Pending && !bytes.Equal(m.Device, id) {
				peers = append(peers, m.Device)
			}
		}
		return ack, authWrite(ctx, tx, "room-receipt", key, groupReceipt{id, digest, ack.Ack.Seq, g.Epoch}, nil)
	})
	if err == nil {
		a.notifyPeers(ctx, peers, transport)
	}
	return response, err
}

func (a *Auth) consumeClaim(ctx context.Context, tx port.AuthTx, owner, request, recipient, ref, group []byte) error {
	if len(request) != 16 || len(ref) != 32 {
		return ErrAuthInvalid
	}
	key := reservationID(owner, request)
	claim, err := optionalRecord[reservation](ctx, tx, "mls-claim", key)
	if err != nil {
		return err
	}
	if claim.Package == nil || len(claim.Group) != 0 || !bytes.Equal(claim.Recipient, recipient) || !bytes.Equal(claim.Package.PackageRef, ref) || claim.Package.ExpiresUnix <= a.now().Unix() {
		return ErrAuthState
	}
	claim.Group = group
	until := time.Unix(claim.Package.ExpiresUnix, 0)
	return authWrite(ctx, tx, "mls-claim", key, claim, &until)
}
