package core

import (
	"bytes"
	"context"
	"slices"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type sharedWelcome struct {
	Welcome   *v1.GroupWelcome
	Remaining int
}
type inboxItem struct{ Group, Commit, Ref []byte }

func (item inboxItem) key() []byte { return bytes.Join([][]byte{item.Group, item.Commit}, nil) }

const inboxKind = "room-inbox"

func queueWelcome(ctx context.Context, tx port.AuthTx, id []byte, item inboxItem) error {
	items, err := optionalRecord[[]inboxItem](ctx, tx, inboxKind, id)
	if err != nil {
		return err
	}
	if len(items) >= maxMailbox {
		return ErrAuthState
	}
	items = append(items, item)
	slices.SortFunc(items, func(a, b inboxItem) int { return bytes.Compare(a.key(), b.key()) })
	return authWrite(ctx, tx, inboxKind, id, items, nil)
}

func (a *Auth) ReadGroupWelcomes(ctx context.Context, token []byte, r *v1.ReadGroupWelcomesRequest) (*v1.ReadGroupWelcomesResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.ReadGroupWelcomesResponse, error) {
		items, err := optionalRecord[[]inboxItem](ctx, tx, inboxKind, id)
		if err != nil {
			return nil, err
		}
		var after []byte
		if p := r.GetPageToken(); len(p) > 0 {
			if len(p) != 48 || !bytes.Equal(p[:16], id) {
				return nil, ErrAuthInvalid
			}
			after = p[16:]
		}
		out := &v1.ReadGroupWelcomesResponse{}
		var last []byte
		for _, item := range items {
			key := item.key()
			if bytes.Compare(key, after) <= 0 {
				continue
			}
			if len(out.Items) == 4 {
				out.NextPageToken = bytes.Join([][]byte{id, last}, nil)
				break
			}
			g, err := authRead[room](ctx, tx, groupKind, item.Group)
			if err != nil {
				return nil, err
			}
			m, err := g.active(id)
			if err != nil || !bytes.Equal(m.JoinID, item.Commit) {
				continue
			}
			w, err := authRead[sharedWelcome](ctx, tx, "room-welcome", key)
			if err != nil {
				return nil, err
			}
			if w.Welcome == nil || w.Remaining < 1 {
				return nil, ErrAuthState
			}
			w.Welcome.PackageRef = item.Ref
			out.Items = append(out.Items, w.Welcome)
			last = key
		}
		return out, nil
	})
}

func (a *Auth) AckGroupWelcome(ctx context.Context, token []byte, r *v1.AckGroupWelcomeRequest) (*v1.AckGroupWelcomeResponse, error) {
	if len(r.GetGroupId()) != 16 || len(r.GetCommitId()) != 16 {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.AckGroupWelcomeResponse, error) {
		return &v1.AckGroupWelcomeResponse{}, dropWelcome(ctx, tx, id, r.GroupId, r.CommitId)
	})
}

// Acknowledgement and removal release the same reference exactly once.
func dropWelcome(ctx context.Context, tx port.AuthTx, id, group, commit []byte) error {
	items, err := optionalRecord[[]inboxItem](ctx, tx, inboxKind, id)
	if err != nil {
		return err
	}
	for i, item := range items {
		if !bytes.Equal(item.Group, group) || !bytes.Equal(item.Commit, commit) {
			continue
		}
		key := item.key()
		w, err := authRead[sharedWelcome](ctx, tx, "room-welcome", key)
		if err != nil {
			return err
		}
		if w.Remaining < 1 {
			return ErrAuthState
		}
		w.Remaining--
		if w.Remaining == 0 {
			err = tx.Delete(ctx, "room-welcome", key)
		} else {
			err = authWrite(ctx, tx, "room-welcome", key, w, nil)
		}
		if err != nil {
			return err
		}
		if err = authWrite(ctx, tx, inboxKind, id, slices.Delete(items, i, i+1), nil); err != nil {
			return err
		}
		break
	}
	return nil
}
