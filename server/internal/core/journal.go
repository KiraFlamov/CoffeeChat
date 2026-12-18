package core

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

const pageSize = 12

// Only disclose the epoch after checking membership and exact retries.
type EpochConflict struct{ Current uint64 }

func (e *EpochConflict) Error() string { return fmt.Sprintf("epoch=%d", e.Current) }
func (e *EpochConflict) Unwrap() error { return ErrAuthState }

type receipt struct {
	Seq    uint64
	Digest []byte
}

func member(ctx context.Context, tx port.AuthTx, group, id []byte) (directGroup, []byte, error) {
	if len(group) != authIDSize {
		return directGroup{}, nil, ErrAuthInvalid
	}
	g, err := authRead[directGroup](ctx, tx, "mls-group", group)
	if err != nil {
		return g, nil, err
	}
	switch {
	case bytes.Equal(g.Sender, id):
		return g, g.Recipient, nil
	case bytes.Equal(g.Recipient, id):
		return g, g.Sender, nil
	default:
		return g, nil, ErrAuthDenied
	}
}

func entryKey(group []byte, seq uint64) []byte {
	return binary.BigEndian.AppendUint64(bytes.Clone(group), seq)
}

type delivery struct {
	ack  *v1.SendAck
	peer []byte
}

func (a *Auth) SendMessage(ctx context.Context, token []byte, r *v1.SendMessageRequest, transport port.Transport) (*v1.SendMessageResponse, error) {
	e := r.GetEnvelope()
	if len(e.GetGroupId()) != 16 || len(e.GetMessageId()) != 16 || len(e.GetSenderDevice()) != 16 || (e.GetKind() != v1.EntryKind_ENTRY_KIND_APPLICATION && e.GetKind() != v1.EntryKind_ENTRY_KIND_COMMIT) || len(e.GetMlsMessage()) == 0 || len(e.GetMlsMessage()) > 8192 {
		return nil, ErrAuthInvalid
	}
	raw, err := proto.MarshalOptions{Deterministic: true}.Marshal(e)
	if err != nil {
		return nil, err
	}
	digest := authHash(raw)
	sent, err := authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*delivery, error) {
		if !bytes.Equal(e.SenderDevice, id) {
			return nil, ErrAuthDenied
		}
		g, peer, err := member(ctx, tx, e.GroupId, id)
		if err != nil {
			return nil, err
		}
		key := bytes.Join([][]byte{e.GroupId, e.MessageId}, nil)
		prev, err := optionalRecord[receipt](ctx, tx, "mls-receipt", key)
		if err != nil {
			return nil, err
		}
		ack := &v1.SendAck{GroupId: e.GroupId, MessageId: e.MessageId, Seq: prev.Seq}
		if prev.Seq != 0 {
			if !bytes.Equal(prev.Digest, digest) {
				return nil, ErrAuthState
			}
			return &delivery{ack: ack}, nil
		}
		if e.Epoch != g.Epoch {
			return nil, &EpochConflict{Current: g.Epoch}
		}
		if e.Kind == v1.EntryKind_ENTRY_KIND_COMMIT {
			g.Epoch++
		}
		ack.Seq = g.NextSeq
		g.NextSeq++
		if err = tx.Put(ctx, "mls-entry", entryKey(e.GroupId, ack.Seq), raw, nil); err != nil {
			return nil, err
		}
		if err = authWrite(ctx, tx, "mls-receipt", key, receipt{ack.Seq, digest}, nil); err != nil {
			return nil, err
		}
		if err = authWrite(ctx, tx, "mls-group", e.GroupId, g, nil); err != nil {
			return nil, err
		}
		return &delivery{ack: ack, peer: peer}, nil
	})
	if err != nil {
		return nil, err
	}
	if transport != nil && sent.peer != nil {
		a.notify(ctx, sent.peer, transport)
	}
	return &v1.SendMessageResponse{Ack: sent.ack}, nil
}

// Сигнал не содержит идентификаторов. Его потеря не отменяет запись в журнал.
func (a *Auth) notify(parent context.Context, peer []byte, transport port.Transport) {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	conn, err := authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (string, error) {
		id, err := tx.Get(ctx, "mls-online", peer)
		if err != nil {
			return "", err
		}
		c, err := authRead[chatConnection](ctx, tx, "chat", id)
		if err != nil {
			return "", err
		}
		s, err := activeSession(ctx, tx, c.SessionHash)
		if err != nil {
			return "", err
		}
		if !bytes.Equal(s.Device, peer) {
			return "", ErrAuthDenied
		}
		return string(id), nil
	})
	if err != nil {
		return
	}
	data, err := proto.Marshal(&v1.ServerFrame{Payload: &v1.ServerFrame_JournalChanged{JournalChanged: &v1.JournalChanged{}}})
	if err == nil {
		_ = transport.Send(ctx, conn, data)
	}
}

func (a *Auth) CheckJournals(ctx context.Context, token []byte, r *v1.CheckJournalsRequest) (*v1.CheckJournalsResponse, error) {
	groups := r.GetGroupIds()
	if len(groups) == 0 || len(groups) > 12 {
		return nil, ErrAuthInvalid
	}
	seen := make(map[string]bool, len(groups))
	for _, group := range groups {
		if len(group) != authIDSize || seen[string(group)] {
			return nil, ErrAuthInvalid
		}
		seen[string(group)] = true
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.CheckJournalsResponse, error) {
		out := &v1.CheckJournalsResponse{LastSeqs: make([]uint64, len(groups))}
		for i, group := range groups {
			g, _, err := member(ctx, tx, group, id)
			if err != nil {
				return nil, err
			}
			out.LastSeqs[i] = g.NextSeq - 1
		}
		return out, nil
	})
}

func (a *Auth) ReadJournal(ctx context.Context, token []byte, r *v1.ReadJournalRequest) (*v1.ReadJournalResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.ReadJournalResponse, error) {
		g, _, err := member(ctx, tx, r.GetGroupId(), id)
		if err != nil {
			return nil, err
		}
		if r.AfterSeq >= g.NextSeq {
			return nil, ErrAuthState
		}
		limit := r.Limit
		if limit == 0 || limit > pageSize {
			limit = pageSize
		}
		result := &v1.ReadJournalResponse{}
		seq := r.AfterSeq + 1
		for ; seq < g.NextSeq && len(result.Entries) < int(limit); seq++ {
			e := &v1.Envelope{}
			if seq == 1 {
				// Первый commit уже сохранён при создании чата.
				e = &v1.Envelope{GroupId: r.GroupId, SenderDevice: g.Sender, Kind: v1.EntryKind_ENTRY_KIND_COMMIT, MlsMessage: g.Commit}
			} else {
				raw, err := tx.Get(ctx, "mls-entry", entryKey(r.GroupId, seq))
				if err != nil {
					return nil, err
				}
				if err = proto.Unmarshal(raw, e); err != nil {
					return nil, err
				}
			}
			result.Entries = append(result.Entries, &v1.JournalEntry{Seq: seq, Envelope: e})
		}
		result.HasMore = seq < g.NextSeq
		return result, nil
	})
}

func (a *Auth) AdvanceCursor(ctx context.Context, token []byte, r *v1.AdvanceCursorRequest) (*v1.AdvanceCursorResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.AdvanceCursorResponse, error) {
		g, _, err := member(ctx, tx, r.GetGroupId(), id)
		if err != nil {
			return nil, err
		}
		if r.Seq >= g.NextSeq {
			return nil, ErrAuthState
		}
		key := bytes.Join([][]byte{id, r.GroupId}, nil)
		old, err := optionalRecord[uint64](ctx, tx, "mls-cursor", key)
		if err != nil {
			return nil, err
		}
		if old < r.Seq {
			old = r.Seq
			err = authWrite(ctx, tx, "mls-cursor", key, old, nil)
		}
		return &v1.AdvanceCursorResponse{Seq: old}, err
	})
}
