package core

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"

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
	page  *v1.ReadJournalResponse
	ack   *v1.SendAck
	peers [][]byte
}

func (a *Auth) SendMessage(ctx context.Context, token []byte, r *v1.SendMessageRequest, transport port.Transport) (*v1.SendMessageResponse, error) {
	e := r.GetEnvelope()
	if r.GetRequestPush() && e.GetKind() != v1.EntryKind_ENTRY_KIND_APPLICATION {
		return nil, ErrAuthInvalid
	}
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
		if errors.Is(err, port.ErrNotFound) {
			return appendGroupMessage(ctx, tx, e, raw, digest, r.Progress)
		}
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
		return &delivery{ack: ack, peers: [][]byte{peer}}, nil
	})
	if err != nil {
		return nil, err
	}
	if r.RequestPush {
		a.deliver(ctx, sent.peers, transport, e)
	} else {
		a.notifyPeers(ctx, sent.peers, transport)
	}
	return &v1.SendMessageResponse{Ack: sent.ack, Page: sent.page}, nil
}

func readMany(ctx context.Context, tx port.AuthTx, kind string, ids [][]byte) (map[string][]byte, error) {
	if batch, ok := tx.(port.AuthBatch); ok && len(ids) > 1 {
		return batch.GetMany(ctx, kind, ids)
	}
	rows := make(map[string][]byte, len(ids))
	for _, id := range ids {
		data, err := tx.Get(ctx, kind, id)
		if errors.Is(err, port.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		rows[string(id)] = data
	}
	return rows, nil
}

// Resolve all links in a single transaction, matching the checks in activeSession.
func onlinePeers(ctx context.Context, tx port.AuthTx, peers [][]byte) ([]string, error) {
	routes, err := activeRoutes(ctx, tx, peers)
	var ids []string
	for _, r := range routes {
		ids = append(ids, r.conn)
	}
	return ids, err
}

type route struct {
	device []byte
	conn   string
	typing bool
}

func activeRoutes(ctx context.Context, tx port.AuthTx, peers [][]byte) ([]route, error) {
	online, err := readMany(ctx, tx, "mls-online", peers)
	if err != nil || len(online) == 0 {
		return nil, err
	}
	var ids [][]byte
	for _, id := range online {
		ids = append(ids, id)
	}
	chats, err := readMany(ctx, tx, "chat", ids)
	if err != nil {
		return nil, err
	}
	hashes := make(map[string][]byte)
	accepts := map[string]bool{}
	var keys [][]byte
	for id, data := range chats {
		var chat chatConnection
		if json.Unmarshal(data, &chat) == nil && len(chat.SessionHash) != 0 {
			hashes[id] = chat.SessionHash
			accepts[id] = chat.AcceptsTyping
			keys = append(keys, chat.SessionHash)
		}
	}
	sessions, err := readMany(ctx, tx, "session", keys)
	if err != nil || len(sessions) == 0 {
		return nil, err
	}
	devices, err := readMany(ctx, tx, "device", peers)
	if err != nil {
		return nil, err
	}
	var connections []route
	for _, peer := range peers {
		id := string(online[string(peer)])
		var session sessionRecord
		if _, ok := devices[string(peer)]; ok && id != "" && len(hashes[id]) > 0 &&
			json.Unmarshal(sessions[string(hashes[id])], &session) == nil && bytes.Equal(session.Device, peer) {
			connections = append(connections, route{peer, id, accepts[id]})
		}
	}
	return connections, nil
}

func (a *Auth) CheckJournals(ctx context.Context, token []byte, r *v1.CheckJournalsRequest) (*v1.CheckJournalsResponse, error) {
	groups := r.GetGroupIds()
	if len(groups) == 0 || len(groups) > 12 || (len(r.Progress) != 0 && len(r.Progress) != len(groups)) {
		return nil, ErrAuthInvalid
	}
	seen := make(map[string]bool, len(groups))
	for _, group := range groups {
		if len(group) != authIDSize || seen[string(group)] {
			return nil, ErrAuthInvalid
		}
		seen[string(group)] = true
	}
	if len(r.OnlineGroupId) > 0 && !seen[string(r.OnlineGroupId)] {
		return nil, ErrAuthInvalid
	}
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.CheckJournalsResponse, error) {
		out := &v1.CheckJournalsResponse{LastSeqs: make([]uint64, len(groups))}
		remaining := pageSize
		lookup := journalFor
		if len(r.Progress) != 0 {
			lookup = roomJournalFor
		}
		for i, group := range groups {
			g, err := lookup(ctx, tx, group, id)
			if err != nil {
				return nil, err
			}
			out.LastSeqs[i] = g.next - 1
			if a.online && bytes.Equal(group, r.OnlineGroupId) && (g.direct != nil || len(r.Progress) > 0 && bytes.Equal(g.join, r.Progress[i].GetJoinId())) {
				out.Online, err = a.snapshot(ctx, tx, id, group, g)
				if err != nil {
					return nil, err
				}
			}
			if len(r.Progress) == 0 {
				continue
			}
			progress := r.Progress[i]
			if g.room == nil || progress == nil {
				return nil, ErrAuthInvalid
			}
			if err := g.check(progress.JoinId, progress.AfterSeq); err != nil {
				return nil, err
			}
			page, err := journalPage(ctx, tx, g, group, progress.AfterSeq, remaining)
			if err != nil {
				return nil, err
			}
			remaining -= len(page.Entries)
			delta := &v1.GroupDelta{Page: page, Epoch: g.room.Epoch, OwnerDevice: g.room.Owner}
			for _, m := range g.room.Members {
				delta.PendingRemoval = delta.PendingRemoval || m.Pending
			}
			out.Deltas = append(out.Deltas, delta)
		}
		if len(r.Progress) != 0 {
			inbox, err := optionalRecord[[]inboxItem](ctx, tx, inboxKind, id)
			if err != nil {
				return nil, err
			}
			out.HasGroupWelcomes = len(inbox) > 0
		}
		return out, nil
	})
}

func (a *Auth) ReadJournal(ctx context.Context, token []byte, r *v1.ReadJournalRequest) (*v1.ReadJournalResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.ReadJournalResponse, error) {
		g, err := journalFor(ctx, tx, r.GetGroupId(), id)
		if err != nil {
			return nil, err
		}
		if err := g.check(r.JoinId, r.AfterSeq); err != nil {
			return nil, err
		}
		limit := r.Limit
		if limit == 0 || limit > pageSize {
			limit = pageSize
		}
		return journalPage(ctx, tx, g, r.GroupId, r.AfterSeq, int(limit))
	})
}

// The caller must validate the current membership interval before reading.
func journalPage(ctx context.Context, tx port.AuthTx, g journalAccess, group []byte, after uint64, limit int) (*v1.ReadJournalResponse, error) {
	result := &v1.ReadJournalResponse{}
	seq := after + 1
	kind := "mls-entry"
	if g.direct == nil {
		kind = entryKind
	}
	var keys [][]byte
	for i, count := seq, 0; i < g.next && count < limit; i, count = i+1, count+1 {
		if i != 1 || g.direct == nil {
			keys = append(keys, entryKey(group, i))
		}
	}
	rows, err := readMany(ctx, tx, kind, keys)
	if err != nil {
		return nil, err
	}
	for ; seq < g.next && len(result.Entries) < limit; seq++ {
		e := &v1.Envelope{}
		if seq == 1 && g.direct != nil {
			// Первый commit уже сохранён при создании чата.
			e = &v1.Envelope{GroupId: group, SenderDevice: g.direct.Sender, Kind: v1.EntryKind_ENTRY_KIND_COMMIT, MlsMessage: g.direct.Commit}
		} else {
			raw, ok := rows[string(entryKey(group, seq))]
			if !ok {
				return nil, port.ErrNotFound
			}
			if err = proto.Unmarshal(raw, e); err != nil {
				return nil, err
			}
		}
		result.Entries = append(result.Entries, &v1.JournalEntry{Seq: seq, Envelope: e})
	}
	result.HasMore = seq < g.next
	return result, nil
}

func (a *Auth) AdvanceCursor(ctx context.Context, token []byte, r *v1.AdvanceCursorRequest) (*v1.AdvanceCursorResponse, error) {
	return authorized(ctx, a, token, func(ctx context.Context, tx port.AuthTx, id []byte) (*v1.AdvanceCursorResponse, error) {
		g, err := journalFor(ctx, tx, r.GetGroupId(), id)
		if err != nil {
			return nil, err
		}
		if err := g.check(r.JoinId, r.Seq); err != nil {
			return nil, err
		}
		key := bytes.Join([][]byte{id, r.GroupId}, nil)
		kind := "mls-cursor"
		if g.direct == nil {
			kind = cursorKind
			key = intervalKey(r.GroupId, id, g.join)
		}
		old, err := optionalRecord[uint64](ctx, tx, kind, key)
		if err != nil {
			return nil, err
		}
		if old < r.Seq {
			old = r.Seq
			err = authWrite(ctx, tx, kind, key, old, nil)
		}
		return &v1.AdvanceCursorResponse{Seq: old}, err
	})
}

func appendGroupMessage(ctx context.Context, tx port.AuthTx, e *v1.Envelope, raw, digest []byte, progress *v1.GroupProgress) (*delivery, error) {
	if e.Kind != v1.EntryKind_ENTRY_KIND_APPLICATION {
		return nil, ErrAuthInvalid
	}
	g, err := authRead[room](ctx, tx, groupKind, e.GroupId)
	if err != nil {
		return nil, err
	}
	sender, err := g.active(e.SenderDevice)
	if err != nil {
		return nil, err
	}
	key := bytes.Join([][]byte{e.GroupId, e.MessageId}, nil)
	prev, err := optionalRecord[groupReceipt](ctx, tx, "room-receipt", key)
	if err != nil {
		return nil, err
	}
	ack := &v1.SendAck{GroupId: e.GroupId, MessageId: e.MessageId, Seq: prev.Seq}
	if prev.Seq != 0 {
		if prev.Seq <= sender.JoinSeq || !bytes.Equal(prev.Sender, e.SenderDevice) || !bytes.Equal(prev.Digest, digest) {
			return nil, ErrAuthState
		}
		return &delivery{ack: ack}, nil
	}
	if e.Epoch != g.Epoch {
		return nil, &EpochConflict{Current: g.Epoch}
	}
	if g.NextSeq >= math.MaxInt64 {
		return nil, ErrAuthState
	}
	var peers [][]byte
	for _, m := range g.Members {
		if m.Pending {
			return nil, ErrAuthState
		}
		if !bytes.Equal(m.Device, e.SenderDevice) {
			peers = append(peers, m.Device)
		}
	}
	devices, err := readMany(ctx, tx, "device", peers)
	if err != nil {
		return nil, err
	}
	if len(devices) != len(peers) {
		return nil, ErrAuthState
	}
	// Read only the intervening records before writing. A retry or a long
	// gap still uses ReadJournal. Never advance the durable cursor here.
	var page *v1.ReadJournalResponse
	if progress != nil {
		j := journalAccess{next: g.NextSeq, floor: sender.JoinSeq, join: sender.JoinID, room: &g}
		if err := j.check(progress.JoinId, progress.AfterSeq); err != nil {
			return nil, err
		}
		if g.NextSeq-progress.AfterSeq <= pageSize {
			page = &v1.ReadJournalResponse{}
			if g.NextSeq-progress.AfterSeq > 1 {
				page, err = journalPage(ctx, tx, j, e.GroupId, progress.AfterSeq, pageSize-1)
				if err != nil {
					return nil, err
				}
			}
			page.Entries = append(page.Entries, &v1.JournalEntry{Seq: g.NextSeq, Envelope: e})
		}
	}
	ack.Seq = g.NextSeq
	g.NextSeq++
	if err = tx.Put(ctx, entryKind, entryKey(e.GroupId, ack.Seq), raw, nil); err != nil {
		return nil, err
	}
	if err = authWrite(ctx, tx, "room-receipt", key, groupReceipt{e.SenderDevice, digest, ack.Seq, g.Epoch}, nil); err != nil {
		return nil, err
	}
	if err = authWrite(ctx, tx, groupKind, e.GroupId, g, nil); err != nil {
		return nil, err
	}
	return &delivery{ack: ack, peers: peers, page: page}, nil
}
