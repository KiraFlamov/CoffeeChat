package core

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type loginRecord struct {
	Device    []byte
	Challenge []byte
}

type sessionRecord struct {
	Device  []byte
	Expires time.Time
}

type chatConnection struct {
	AcceptsTyping bool
	SessionHash   []byte
	TicketHash    []byte
}

func (a *Auth) BeginSession(ctx context.Context, req *v1.BeginSessionRequest) (*v1.BeginSessionResponse, error) {
	if len(req.GetDeviceId()) != authIDSize {
		return nil, ErrAuthInvalid
	}
	id, challenge := authRandom(authIDSize), authRandom(authSecretSize)
	expires := a.now().Add(challengeTTL)
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.BeginSessionResponse, error) {
		if _, err := tx.Get(ctx, "device", req.GetDeviceId()); err != nil {
			return nil, err
		}
		err := authWrite(ctx, tx, "login", id, loginRecord{req.GetDeviceId(), challenge}, &expires)
		return &v1.BeginSessionResponse{LoginRequestId: id, Challenge: challenge, ExpiresAt: timestamppb.New(expires)}, err
	})
}

func (a *Auth) CompleteSession(ctx context.Context, req *v1.CompleteSessionRequest) (*v1.CompleteSessionResponse, error) {
	if len(req.GetDeviceId()) != authIDSize || len(req.GetLoginRequestId()) != authIDSize ||
		len(req.GetLoginSignature()) != ed25519.SignatureSize {
		return nil, ErrAuthInvalid
	}
	token := authRandom(authSecretSize)
	session := sessionRecord{Device: req.GetDeviceId(), Expires: a.now().Add(sessionTTL)}
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.CompleteSessionResponse, error) {
		login, err := authRead[loginRecord](ctx, tx, "login", req.GetLoginRequestId())
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(login.Device, req.GetDeviceId()) {
			return nil, ErrAuthDenied
		}
		device, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", login.Device)
		if err != nil {
			return nil, err
		}
		message := a.signedBytes("coffeechat/login/v1", login.Device, req.GetLoginRequestId(), login.Challenge)
		if !ed25519.Verify(device.GetBinding().GetLoginKey(), message, req.GetLoginSignature()) {
			return nil, ErrAuthDenied
		}
		if err := tx.Delete(ctx, "login", req.GetLoginRequestId()); err != nil {
			return nil, err
		}
		err = authWrite(ctx, tx, "session", authHash(token), session, &session.Expires)
		return &v1.CompleteSessionResponse{BearerToken: base64.RawURLEncoding.EncodeToString(token),
			ExpiresAt: timestamppb.New(session.Expires)}, err
	})
}

func activeSession(ctx context.Context, tx port.AuthTx, hash []byte) (sessionRecord, error) {
	session, err := authRead[sessionRecord](ctx, tx, "session", hash)
	if err != nil {
		return session, err
	}
	_, err = tx.Get(ctx, "device", session.Device)
	return session, err
}

func (a *Auth) RevokeSession(ctx context.Context, token []byte) error {
	return a.store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		return tx.Delete(ctx, "session", authHash(token))
	})
}

func (a *Auth) IssueWebSocketTicket(ctx context.Context, token []byte) (*v1.IssueWebSocketTicketResponse, error) {
	hash, ticket := authHash(token), authRandom(authSecretSize)
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.IssueWebSocketTicketResponse, error) {
		session, err := activeSession(ctx, tx, hash)
		if err != nil {
			return nil, err
		}
		expires := a.now().Add(ticketTTL)
		if session.Expires.Before(expires) {
			expires = session.Expires
		}
		err = tx.Put(ctx, "ticket", authHash(ticket), hash, &expires)
		return &v1.IssueWebSocketTicketResponse{Ticket: ticket, ExpiresAt: timestamppb.New(expires)}, err
	})
}

func (a *Auth) OpenChat(ctx context.Context, connectionID string) error {
	expires := a.now().Add(ticketTTL)
	return a.store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		_, err := tx.Get(ctx, "chat", []byte(connectionID))
		if err == nil {
			return nil
		}
		if !errors.Is(err, port.ErrNotFound) {
			return err
		}
		return authWrite(ctx, tx, "chat", []byte(connectionID), chatConnection{}, &expires)
	})
}

func (a *Auth) CloseChat(ctx context.Context, connectionID string) error {
	return a.store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		return tx.Delete(ctx, "chat", []byte(connectionID))
	})
}

func (a *Auth) AuthenticateChat(ctx context.Context, connectionID string, ticket []byte, acceptsTyping bool) (*v1.Authenticated, error) {
	if len(ticket) != authSecretSize {
		return nil, ErrAuthInvalid
	}
	id, ticketHash := []byte(connectionID), authHash(ticket)
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.Authenticated, error) {
		state, err := authRead[chatConnection](ctx, tx, "chat", id)
		if err != nil {
			return nil, err
		}
		if len(state.SessionHash) != 0 {
			if !bytes.Equal(state.TicketHash, ticketHash) {
				return nil, ErrAuthState
			}
			session, err := activeSession(ctx, tx, state.SessionHash)
			return &v1.Authenticated{ExpiresAt: timestamppb.New(session.Expires)}, err
		}
		hash, err := tx.Get(ctx, "ticket", ticketHash)
		if err != nil {
			return nil, err
		}
		session, err := activeSession(ctx, tx, hash)
		if err != nil {
			return nil, err
		}
		if err := tx.Delete(ctx, "ticket", ticketHash); err != nil {
			return nil, err
		}
		if err = tx.Put(ctx, "mls-online", session.Device, id, &session.Expires); err != nil {
			return nil, err
		}
		err = authWrite(ctx, tx, "chat", id, chatConnection{SessionHash: hash, TicketHash: ticketHash, AcceptsTyping: acceptsTyping}, &session.Expires)
		return &v1.Authenticated{ExpiresAt: timestamppb.New(session.Expires)}, err
	})
}
