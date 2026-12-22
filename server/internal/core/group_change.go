package core

import (
	"bytes"
	"context"
	"slices"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

func validateChange(r *v1.CommitGroupRequest, c *v1.GroupCommitContext, x *v1.GroupChange) error {
	n := len(x.MembersAfter)
	if n < 1 || n > maxMembers || len(x.JoinIdsAfter) != n || len(x.OwnerAfter) != authIDSize || (c.Leave != nil && x.Action != v1.GroupAction_GROUP_ACTION_REMOVE) {
		return ErrAuthInvalid
	}
	for i, id := range x.MembersAfter {
		if len(id) != authIDSize || len(x.JoinIdsAfter[i]) != authIDSize || (i > 0 && bytes.Compare(x.MembersAfter[i-1], id) >= 0) {
			return ErrAuthInvalid
		}
	}
	additions, targetSize := 0, 0
	switch x.Action {
	case v1.GroupAction_GROUP_ACTION_CREATE:
		if n < 2 || r.Envelope.Epoch != 0 {
			return ErrAuthInvalid
		}
		additions = n - 1
	case v1.GroupAction_GROUP_ACTION_ADD:
		additions = 1
	case v1.GroupAction_GROUP_ACTION_REMOVE, v1.GroupAction_GROUP_ACTION_TRANSFER:
		targetSize = authIDSize
	case v1.GroupAction_GROUP_ACTION_ROTATE:
	default:
		return ErrAuthInvalid
	}
	if len(x.TargetDevice) != targetSize || len(c.Additions) != additions || len(x.PackageRefs) != additions || len(r.ClaimIds) != additions || (additions > 0) != (len(r.Welcome) > 0) {
		return ErrAuthInvalid
	}
	return nil
}

// Derive the new roster from the stored intervals. The sender's snapshot is
// checked against this result and never supplies an existing member's join ID.
func (a *Auth) applyChange(ctx context.Context, tx port.AuthTx, g *room, r *v1.CommitGroupRequest, c *v1.GroupCommitContext, x *v1.GroupChange) error {
	e := r.Envelope
	transfer := x.Action == v1.GroupAction_GROUP_ACTION_TRANSFER
	if !transfer && !bytes.Equal(g.Owner, x.OwnerAfter) {
		return ErrAuthInvalid
	}
	if x.Action != v1.GroupAction_GROUP_ACTION_ROTATE && c.Leave == nil && !bytes.Equal(e.SenderDevice, g.Owner) {
		return ErrAuthDenied
	}
	for _, m := range g.Members {
		if x.Action == v1.GroupAction_GROUP_ACTION_REMOVE && !bytes.Equal(m.Device, g.Owner) {
			continue
		}
		blocked, err := unavailable(ctx, tx, m)
		if err != nil {
			return err
		}
		if blocked {
			return ErrAuthState
		}
	}
	if transfer {
		if !bytes.Equal(x.OwnerAfter, x.TargetDevice) || bytes.Equal(x.TargetDevice, g.Owner) {
			return ErrAuthInvalid
		}
		if _, err := g.active(x.TargetDevice); err != nil {
			return err
		}
		g.Owner = x.TargetDevice
	}
	if x.Action == v1.GroupAction_GROUP_ACTION_REMOVE {
		if bytes.Equal(x.TargetDevice, g.Owner) {
			return ErrAuthInvalid
		}
		i := slices.IndexFunc(g.Members, func(m membership) bool { return bytes.Equal(m.Device, x.TargetDevice) })
		if i < 0 {
			return ErrAuthState
		}
		removed := g.Members[i]
		// Only the exact request previously authenticated by RequestLeave can
		// delegate a single removal. A blocked device alone grants no permission.
		if !proto.Equal(removed.Leave, c.Leave) || (c.Leave != nil && (!removed.Pending || !bytes.Equal(c.Leave.DeviceId, removed.Device) || !bytes.Equal(c.Leave.JoinId, removed.JoinID) || !bytes.Equal(c.Leave.GroupId, e.GroupId))) {
			return ErrAuthDenied
		}
		removed.LeaveSeq = g.NextSeq
		if err := saveInterval(ctx, tx, e.GroupId, removed); err != nil {
			return err
		}
		if err := dropWelcome(ctx, tx, removed.Device, e.GroupId, removed.JoinID); err != nil {
			return err
		}
		g.Members = slices.Delete(g.Members, i, i+1)
	}
	if len(c.Additions) > 0 {
		if err := a.addMembers(ctx, tx, g, r, c, x); err != nil {
			return err
		}
	}
	if len(g.Members) != len(x.MembersAfter) {
		return ErrAuthInvalid
	}
	for i, m := range g.Members {
		if !bytes.Equal(m.Device, x.MembersAfter[i]) || !bytes.Equal(m.JoinID, x.JoinIdsAfter[i]) {
			return ErrAuthInvalid
		}
	}
	return nil
}

func (a *Auth) addMembers(ctx context.Context, tx port.AuthTx, g *room, r *v1.CommitGroupRequest, c *v1.GroupCommitContext, x *v1.GroupChange) error {
	e := r.Envelope
	creating := x.Action == v1.GroupAction_GROUP_ACTION_CREATE
	if creating {
		g.Members = []membership{{Device: g.Owner, JoinID: e.MessageId, JoinSeq: 0}}
	}
	if len(g.Members)+len(c.Additions) > maxMembers {
		return ErrAuthState
	}
	w := &v1.GroupWelcome{GroupId: e.GroupId, CommitId: e.MessageId, JoinSeq: g.NextSeq, Epoch: g.Epoch + 1, OwnerDevice: g.Owner, Welcome: r.Welcome, Context: r.Context}
	users, keys, refs := map[string]bool{}, map[string]bool{}, map[string]bool{}
	next := make([]membership, 0, len(x.MembersAfter))
	j := 0
	for _, device := range x.MembersAfter {
		d, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", device)
		if err != nil {
			return err
		}
		b := d.GetBinding()
		if !bytes.Equal(b.GetDeviceId(), device) || users[string(b.UserId)] || keys[string(b.MlsKey)] {
			return ErrAuthInvalid
		}
		users[string(b.UserId)], keys[string(b.MlsKey)] = true, true
		w.Devices = append(w.Devices, d)
		old, oldErr := g.active(device)
		if oldErr == nil && !creating {
			next = append(next, old)
			continue
		}
		version, err := optionalRecord[uint32](ctx, tx, eventKind, device)
		if err != nil {
			return err
		}
		if version != 2 {
			return ErrAuthState
		}
		m := old
		if oldErr != nil {
			if j >= len(c.Additions) || !proto.Equal(c.Additions[j], d) || refs[string(x.PackageRefs[j])] {
				return ErrAuthInvalid
			}
			ref := x.PackageRefs[j]
			refs[string(ref)] = true
			if err := a.consumeClaim(ctx, tx, g.Owner, r.ClaimIds[j], device, ref, e.GroupId); err != nil {
				return err
			}
			if err := queueWelcome(ctx, tx, device, inboxItem{e.GroupId, e.MessageId, ref}); err != nil {
				return err
			}
			m = membership{Device: device, JoinID: e.MessageId, JoinSeq: g.NextSeq}
			j++
		}
		if err := saveInterval(ctx, tx, e.GroupId, m); err != nil {
			return err
		}
		next = append(next, m)
	}
	// Sorted unique IDs and this cardinality check require every old member to remain.
	if j != len(c.Additions) || len(next) != len(g.Members)+j {
		return ErrAuthInvalid
	}
	g.Members = next
	key := bytes.Join([][]byte{e.GroupId, e.MessageId}, nil)
	return authWrite(ctx, tx, "room-welcome", key, sharedWelcome{Welcome: w, Remaining: j}, nil)
}
