package core

import (
	"bytes"
	"context"
	"errors"
	"slices"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

// Separate record kinds keep stage 1 records readable without a backfill.
const (
	groupKind       = "room"
	intervalKind    = "room-member"
	indexKind       = "room-index"
	cursorKind      = "room-cursor"
	entryKind       = "room-entry"
	maxMembers      = 10
	maxActiveGroups = 200
)

type room struct {
	ClosedByRequest []byte
	Owner           []byte
	Epoch, NextSeq  uint64
	Members         []membership
}
type membership struct {
	Leave             *v1.RequestLeaveRequest
	Device, JoinID    []byte
	JoinSeq, LeaveSeq uint64
	Pending           bool
}

func (g room) active(id []byte) (membership, error) {
	for _, m := range g.Members {
		if bytes.Equal(m.Device, id) && !m.Pending && m.LeaveSeq == 0 && len(m.JoinID) == authIDSize {
			return m, nil
		}
	}
	return membership{}, ErrAuthDenied
}

func intervalKey(group, id, join []byte) []byte {
	return bytes.Join([][]byte{group, id, join}, nil)
}

// The interval, cursor and reverse index change in the same transaction as the room.
func saveInterval(ctx context.Context, tx port.AuthTx, group []byte, m membership) error {
	if len(group) != authIDSize || len(m.Device) != authIDSize || len(m.JoinID) != authIDSize || (m.LeaveSeq != 0 && m.LeaveSeq <= m.JoinSeq) {
		return ErrAuthInvalid
	}
	key := intervalKey(group, m.Device, m.JoinID)
	groups, err := optionalRecord[[][]byte](ctx, tx, indexKind, m.Device)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(groups, func(g []byte) bool { return bytes.Equal(g, group) })
	if m.LeaveSeq == 0 {
		if i >= 0 || len(groups) >= maxActiveGroups {
			return ErrAuthState
		}
		if err := requireUnused(ctx, tx, intervalKind, key); err != nil {
			return err
		}
		groups = append(groups, group)
		if err := authWrite(ctx, tx, cursorKind, key, m.JoinSeq, nil); err != nil {
			return err
		}
	} else {
		current, err := authRead[membership](ctx, tx, intervalKind, key)
		if err != nil {
			return err
		}
		if i < 0 || current.LeaveSeq != 0 || current.JoinSeq != m.JoinSeq {
			return ErrAuthState
		}
		groups = slices.Delete(groups, i, i+1)
	}
	if err := authWrite(ctx, tx, indexKind, m.Device, groups, nil); err != nil {
		return err
	}
	return authWrite(ctx, tx, intervalKind, key, m, nil)
}

func requireUnused(ctx context.Context, tx port.AuthTx, kind string, id []byte) error {
	_, err := tx.Get(ctx, kind, id)
	if errors.Is(err, port.ErrNotFound) {
		return nil
	}
	if err == nil {
		return ErrAuthState
	}
	return err
}

type journalAccess struct {
	next, floor uint64
	join        []byte
	direct      *directGroup
	room        *room
}

func journalFor(ctx context.Context, tx port.AuthTx, group, id []byte) (journalAccess, error) {
	g, _, err := member(ctx, tx, group, id)
	if err == nil {
		return journalAccess{next: g.NextSeq, direct: &g}, nil
	}
	if !errors.Is(err, port.ErrNotFound) {
		return journalAccess{}, err
	}
	return roomJournalFor(ctx, tx, group, id)
}

func roomJournalFor(ctx context.Context, tx port.AuthTx, group, id []byte) (journalAccess, error) {
	r, err := authRead[room](ctx, tx, groupKind, group)
	if err != nil {
		return journalAccess{}, err
	}
	m, err := r.active(id)
	if err != nil {
		return journalAccess{}, err
	}
	return journalAccess{next: r.NextSeq, floor: m.JoinSeq, join: m.JoinID, room: &r}, nil
}

func (j journalAccess) check(join []byte, seq uint64) error {
	if !bytes.Equal(join, j.join) || seq < j.floor {
		return ErrAuthDenied
	}
	if seq >= j.next {
		return ErrAuthState
	}
	return nil
}
