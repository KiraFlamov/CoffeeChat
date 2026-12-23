package core

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

type AdminReply struct {
	Nonce, Token, Invite string
	Rows                 []AdminRow
	Limited              bool
}
type AdminRow struct {
	Kind, ID, Detail, Fingerprint string
	At                            time.Time
}
type adminSession struct{ ID string }
type adminAudit struct {
	Action, Target, Actor string
	At                    time.Time
}

func (a *Auth) Admin(ctx context.Context, origin string, r AdminRequest) (AdminReply, error) {
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (AdminReply, error) {
		var out AdminReply
		if r.Action == "grant" || r.Action == "retire" {
			if !a.checkGrant(r.Grant, r.Action, origin) {
				return out, ErrAuthDenied
			}
			id := []byte(r.Grant.ID)
			if _, err := tx.Get(ctx, "retired", id); err == nil {
				return out, ErrAuthDenied
			} else if !errors.Is(err, port.ErrNotFound) {
				return out, err
			}
			if r.Action == "retire" {
				if err := tx.Delete(ctx, "delegate", id); err != nil {
					return out, err
				}
				if err := tx.Put(ctx, "retired", id, []byte{1}, nil); err != nil {
					return out, err
				}
			} else {
				if _, err := tx.Get(ctx, "delegate", id); err == nil {
					return out, ErrAuthState
				} else if !errors.Is(err, port.ErrNotFound) {
					return out, err
				}
				if err := authWrite(ctx, tx, "delegate", id, r.Grant, nil); err != nil {
					return out, err
				}
			}
			return out, a.logAdmin(ctx, tx, r.Action, r.Grant.ID, "root")
		}
		if r.Action == "list" || r.Action == "logout" {
			token, err := parseSessionSecret(r.Token)
			if err != nil {
				return out, err
			}
			session, err := authRead[adminSession](ctx, tx, "admin-session", authHash(token))
			if err != nil {
				return out, err
			}
			if r.Action == "logout" {
				return out, tx.Delete(ctx, "admin-session", authHash(token))
			}
			key, err := authRead[Delegation](ctx, tx, "delegate", []byte(session.ID))
			if err != nil || !a.checkGrant(key, "grant", origin) {
				return out, ErrAuthDenied
			}
			return a.adminList(ctx, tx)
		}
		// Only a server-issued challenge may be signed. Store one MAC key per stand.
		macKey, err := tx.Get(ctx, "admin-secret", a.fingerprint[:])
		if errors.Is(err, port.ErrNotFound) && r.Action == "challenge" {
			macKey = authRandom(32)
			err = tx.Put(ctx, "admin-secret", a.fingerprint[:], macKey, nil)
		}
		if err != nil {
			return out, err
		}
		mac := hmac.New(sha256.New, macKey)
		if r.Action == "challenge" {
			value := strconv.FormatInt(a.now().Unix(), 10) + "." + b64.EncodeToString(authRandom(32))
			mac.Write([]byte(value))
			return AdminReply{Nonce: value + "." + b64.EncodeToString(mac.Sum(nil))}, nil
		}
		stamp, rest, ok := strings.Cut(r.Nonce, ".")
		randPart, tag, _ := strings.Cut(rest, ".")
		mac.Write([]byte(stamp + "." + randPart))
		if !hmac.Equal([]byte(tag), []byte(b64.EncodeToString(mac.Sum(nil)))) {
			return out, ErrAuthDenied
		}
		sec, err := strconv.ParseInt(stamp, 10, 64)
		salt, e := b64.DecodeString(randPart)
		age := a.now().Sub(time.Unix(sec, 0))
		if !ok || err != nil || e != nil || len(salt) != 32 || age < 0 || age > 2*time.Minute || len(r.ID) != 64 || len(r.Target) > 128 {
			return out, ErrAuthDenied
		}
		key, err := authRead[Delegation](ctx, tx, "delegate", []byte(r.ID))
		if err != nil {
			return out, err
		}
		if err = a.assertion(key, r, origin); err != nil {
			return out, err
		}
		nonce := authHash([]byte(r.Nonce))
		if _, err = tx.Get(ctx, "admin-used", nonce); err == nil {
			return out, ErrAuthDenied
		} else if !errors.Is(err, port.ErrNotFound) {
			return out, err
		}
		until := a.now().Add(3 * time.Minute)
		if err = tx.Put(ctx, "admin-used", nonce, []byte{1}, &until); err != nil {
			return out, err
		}
		if r.Action == "login" {
			token := authRandom(32)
			expiry := a.now().Add(10 * time.Minute)
			out.Token = b64.EncodeToString(token)
			err = authWrite(ctx, tx, "admin-session", authHash(token), adminSession{r.ID}, &expiry)
		} else {
			err = a.change(ctx, tx, r, &out)
		}
		if err != nil {
			return AdminReply{}, err
		}
		return out, a.logAdmin(ctx, tx, r.Action, r.Target, r.ID)
	})
}

func (a *Auth) logAdmin(ctx context.Context, tx port.AuthTx, action, target, actor string) error {
	now := a.now()
	until := now.Add(30 * 24 * time.Hour)
	return authWrite(ctx, tx, "admin-log", []byte(strconv.FormatInt(now.UnixNano(), 10)+"-"+hex.EncodeToString(authRandom(8))), adminAudit{action, target, actor, now}, &until)
}

func (a *Auth) change(ctx context.Context, tx port.AuthTx, r AdminRequest, out *AdminReply) error {
	if r.Action == "invite" {
		hours, err := strconv.Atoi(r.Target)
		if err != nil || (hours != 1 && hours != 24) {
			return ErrAuthInvalid
		}
		secret := authRandom(32)
		rec := inviteRecord{ID: authRandom(16), Expires: a.now().Add(time.Duration(hours) * time.Hour)}
		raw, err := json.Marshal(map[string]string{"invite_token": b64.EncodeToString(secret), "admin_fingerprint": hex.EncodeToString(a.fingerprint[:])})
		if err != nil {
			return err
		}
		out.Invite = string(raw)
		return authWrite(ctx, tx, "invite", authHash(secret), rec, &rec.Expires)
	}
	id, err := hex.DecodeString(r.Target)
	if err != nil || len(id) != 16 && len(id) != 32 {
		return ErrAuthInvalid
	}
	switch r.Action {
	case "approve", "reject":
		enrollment, err := hex.DecodeString(r.Enrollment)
		if err != nil || len(enrollment) != 16 {
			return ErrAuthInvalid
		}
		rec, err := authRead[enrollmentRecord](ctx, tx, "enrollment", enrollment)
		if err != nil {
			return err
		}
		fp, err := a.DeviceFingerprint(rec.Binding)
		if err != nil || hex.EncodeToString(fp[:]) != r.Target || rec.status(a.now()) != v1.EnrollmentStatus_ENROLLMENT_STATUS_AWAITING_APPROVAL {
			return ErrAuthState
		}
		if r.Action == "reject" {
			return tx.Delete(ctx, "enrollment", enrollment)
		}
		grant, err := authRead[Delegation](ctx, tx, "delegate", []byte(r.ID))
		if err != nil {
			return err
		}
		proof, err := json.Marshal(deviceProof{grant, r.Nonce, r.Client, r.Data, r.Signature})
		if err != nil {
			return err
		}
		_, err = a.approve(ctx, tx, &v1.ApprovedDevice{Binding: rec.Binding, AdminSignature: proof})
		return err
	case "cancel":
		rec, err := authRead[inviteRecord](ctx, tx, "invite", id)
		if err != nil {
			return err
		}
		if len(rec.Redeemed) > 0 {
			return ErrAuthState
		}
		return tx.Delete(ctx, "invite", id)
	case "end":
		session, err := optionalRecord[sessionRecord](ctx, tx, "session", id)
		if err != nil {
			return err
		}
		if len(session.Device) > 0 {
			if err = removeSubscription(ctx, tx, session.Device, nil); err != nil {
				return err
			}
		}
		return tx.Delete(ctx, "session", id)
	case "revoke":
		if r.Target == r.ID {
			return ErrAuthDenied
		}
		if _, err := tx.Get(ctx, "delegate", []byte(r.Target)); err != nil {
			return err
		}
		if err := tx.Delete(ctx, "delegate", []byte(r.Target)); err != nil {
			return err
		}
		return tx.Put(ctx, "retired", []byte(r.Target), []byte{1}, nil)
	case "block", "restore", "remove":
		from, to := "device", "blocked"
		if r.Action == "restore" || r.Action == "remove" {
			from, to = to, from
		}
		device, err := tx.Get(ctx, from, id)
		if err != nil {
			return err
		}
		if r.Action != "restore" {
			if err := clearActivity(ctx, tx, id); err != nil {
				return err
			}
		}
		if r.Action == "block" {
			// Terminate existing sessions even when access is subsequently restored.
			sessions, err := tx.List(ctx, "session")
			if err != nil {
				return err
			}
			if len(sessions) > port.AdminLimit {
				return ErrAuthState
			}
			for _, row := range sessions {
				var session sessionRecord
				if err = json.Unmarshal(row.Payload, &session); err != nil {
					return err
				}
				if hex.EncodeToString(session.Device) == r.Target {
					if err = tx.Delete(ctx, "session", row.ID); err != nil {
						return err
					}
				}
			}
		}
		if r.Action != "remove" {
			if err := tx.Put(ctx, to, id, device, nil); err != nil {
				return err
			}
		} else {
			if err := clearGroupInbox(ctx, tx, id); err != nil {
				return err
			}
			if err := tx.Delete(ctx, "mls-pool", id); err != nil {
				return err
			}
		}
		return tx.Delete(ctx, from, id)
	}
	return ErrAuthInvalid
}

func (a *Auth) adminList(ctx context.Context, tx port.AuthTx) (AdminReply, error) {
	out := AdminReply{Rows: []AdminRow{}}
	for _, kind := range []string{"enrollment", "invite", "device", "blocked", "session", "delegate", "admin-log"} {
		records, err := tx.List(ctx, kind)
		if err != nil {
			return out, err
		}
		if len(records) > port.AdminLimit {
			out.Limited = true
			records = records[:port.AdminLimit]
		}
		for _, row := range records {
			item := AdminRow{ID: hex.EncodeToString(row.ID), Kind: kind}
			switch kind {
			case "enrollment":
				var rec enrollmentRecord
				if err = json.Unmarshal(row.Payload, &rec); err != nil {
					return out, err
				}
				if rec.status(a.now()) != v1.EnrollmentStatus_ENROLLMENT_STATUS_AWAITING_APPROVAL {
					continue
				}
				inv, err := authRead[inviteRecord](ctx, tx, "invite", rec.InviteHash)
				if errors.Is(err, port.ErrNotFound) || len(inv.Redeemed) > 0 {
					continue
				}
				if err != nil {
					return out, err
				}
				fp, err := a.DeviceFingerprint(rec.Binding)
				if err != nil {
					return out, err
				}
				item.Detail = hex.EncodeToString(rec.Binding.GetInviteId())
				item.Fingerprint = hex.EncodeToString(fp[:])
				item.At = rec.Expires
			case "invite":
				var rec inviteRecord
				if err = json.Unmarshal(row.Payload, &rec); err != nil {
					return out, err
				}
				if len(rec.Redeemed) > 0 {
					continue
				}
				item.Detail = hex.EncodeToString(rec.ID)
				item.At = rec.Expires
			case "device", "blocked":
				var rec v1.ApprovedDevice
				if err = json.Unmarshal(row.Payload, &rec); err != nil {
					return out, err
				}
				item.Detail = hex.EncodeToString(rec.GetBinding().GetUserId())
			case "session":
				var rec sessionRecord
				if err = json.Unmarshal(row.Payload, &rec); err != nil {
					return out, err
				}
				item.Detail = hex.EncodeToString(rec.Device)
				item.At = rec.Expires
			case "delegate":
				item.ID = string(row.ID)
			case "admin-log":
				var rec adminAudit
				if err = json.Unmarshal(row.Payload, &rec); err != nil {
					return out, err
				}
				item.ID = rec.Actor
				item.Detail = rec.Action
				item.Fingerprint = rec.Target
				item.At = rec.At
			}
			out.Rows = append(out.Rows, item)
		}
	}
	return out, nil
}
