package core

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "git.sourcecraft.dev/drflamov/coffeechat/server/gen/coffeechat/v1"
	"git.sourcecraft.dev/drflamov/coffeechat/server/internal/port"
)

// DeviceFingerprint вычисляет отпечаток подписываемых администратором данных.
func (a *Auth) DeviceFingerprint(binding *v1.DeviceBinding) ([sha256.Size]byte, error) {
	if !validBinding(binding) {
		return [sha256.Size]byte{}, ErrAuthInvalid
	}
	return sha256.Sum256(a.bindingBytes("coffeechat/device/v1", binding)), nil
}

// SignDevice signs a validated binding offline with the administrator key.
func SignDevice(privateKey ed25519.PrivateKey, binding *v1.DeviceBinding) (*v1.ApprovedDevice, error) {
	if len(privateKey) != ed25519.PrivateKeySize || !validBinding(binding) {
		return nil, ErrAuthInvalid
	}
	a := Auth{fingerprint: sha256.Sum256(privateKey[ed25519.SeedSize:])}
	signature := ed25519.Sign(privateKey, a.bindingBytes("coffeechat/device/v1", binding))
	return &v1.ApprovedDevice{Binding: binding, AdminSignature: signature}, nil
}

type inviteRecord struct {
	ID       []byte
	Expires  time.Time
	Redeemed []byte
}

type enrollmentRecord struct {
	Binding        *v1.DeviceBinding
	InviteHash     []byte
	StatusHash     []byte
	Challenge      []byte
	ChallengeUntil time.Time
	Expires        time.Time
	Proof          []byte
	Approval       []byte
}

// CreateInvite is a privileged database operation exposed through the admin CLI.
func (a *Auth) CreateInvite(ctx context.Context) ([]byte, error) {
	secret := authRandom(authSecretSize)
	record := inviteRecord{ID: authRandom(authIDSize), Expires: a.now().Add(inviteTTL)}
	err := a.store.AuthTransaction(ctx, func(ctx context.Context, tx port.AuthTx) error {
		return authWrite(ctx, tx, "invite", authHash(secret), record, &record.Expires)
	})
	return secret, err
}

func (a *Auth) BeginEnrollment(ctx context.Context, req *v1.BeginEnrollmentRequest) (*v1.BeginEnrollmentResponse, error) {
	if len(req.GetInviteToken()) != authSecretSize || len(req.GetLoginKey()) != ed25519.PublicKeySize ||
		len(req.GetMlsKey()) != ed25519.PublicKeySize || bytes.Equal(req.GetLoginKey(), req.GetMlsKey()) {
		return nil, ErrAuthInvalid
	}
	binding := &v1.DeviceBinding{
		EnrollmentId: authRandom(authIDSize), UserId: authRandom(authIDSize), DeviceId: authRandom(authIDSize),
		LoginKey: req.GetLoginKey(), MlsKey: req.GetMlsKey(),
	}
	statusToken := authRandom(authSecretSize)
	record := enrollmentRecord{Binding: binding, StatusHash: authHash(statusToken),
		InviteHash: authHash(req.GetInviteToken()), Challenge: authRandom(authSecretSize)}
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.BeginEnrollmentResponse, error) {
		invite, err := authRead[inviteRecord](ctx, tx, "invite", record.InviteHash)
		if err != nil {
			return nil, err
		}
		if len(invite.Redeemed) != 0 {
			return nil, ErrAuthDenied
		}
		binding.InviteId = invite.ID
		record.Expires = invite.Expires
		record.ChallengeUntil = a.now().Add(challengeTTL)
		if invite.Expires.Before(record.ChallengeUntil) {
			record.ChallengeUntil = invite.Expires
		}
		purgeAt := record.Expires.Add(inviteTTL)
		err = authWrite(ctx, tx, "enrollment", binding.EnrollmentId, record, &purgeAt)
		return &v1.BeginEnrollmentResponse{Binding: binding, Challenge: record.Challenge,
			ChallengeExpiresAt: timestamppb.New(record.ChallengeUntil), StatusToken: statusToken}, err
	})
}

func (a *Auth) ProveEnrollment(ctx context.Context, req *v1.ProveEnrollmentRequest) (*v1.ProveEnrollmentResponse, error) {
	if len(req.GetEnrollmentId()) != authIDSize || len(req.GetLoginSignature()) != ed25519.SignatureSize {
		return nil, ErrAuthInvalid
	}
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.ProveEnrollmentResponse, error) {
		record, err := authRead[enrollmentRecord](ctx, tx, "enrollment", req.GetEnrollmentId())
		if err != nil {
			return nil, err
		}
		if len(record.Proof) != 0 {
			if !bytes.Equal(record.Proof, req.GetLoginSignature()) {
				return nil, ErrAuthDenied
			}
			return &v1.ProveEnrollmentResponse{Status: record.status(a.now())}, nil
		}
		message := append(a.bindingBytes("coffeechat/enroll/v1", record.Binding), record.Challenge...)
		if !a.now().Before(record.ChallengeUntil) ||
			!ed25519.Verify(record.Binding.GetLoginKey(), message, req.GetLoginSignature()) {
			return nil, ErrAuthDenied
		}
		record.Proof = req.GetLoginSignature()
		record.Challenge = nil
		purgeAt := record.Expires.Add(inviteTTL)
		err = authWrite(ctx, tx, "enrollment", req.GetEnrollmentId(), record, &purgeAt)
		return &v1.ProveEnrollmentResponse{Status: record.status(a.now())}, err
	})
}

func (a *Auth) ApproveEnrollment(ctx context.Context, device *v1.ApprovedDevice) (*v1.ApproveEnrollmentResponse, error) {
	binding := device.GetBinding()
	if !validBinding(binding) || len(device.GetAdminSignature()) != ed25519.SignatureSize {
		return nil, ErrAuthInvalid
	}
	message := a.bindingBytes("coffeechat/device/v1", binding)
	if !ed25519.Verify(a.adminKey, message, device.GetAdminSignature()) {
		return nil, ErrAuthDenied
	}
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.ApproveEnrollmentResponse, error) {
		return a.approve(ctx, tx, device)
	})
}

func (a *Auth) approve(ctx context.Context, tx port.AuthTx, device *v1.ApprovedDevice) (*v1.ApproveEnrollmentResponse, error) {
	binding := device.GetBinding()
	message := a.bindingBytes("coffeechat/device/v1", binding)
	// Read the permanent record first so approval retries outlive the invite.
	approved, err := authRead[*v1.ApprovedDevice](ctx, tx, "device", binding.GetDeviceId())
	if err == nil {
		if !bytes.Equal(a.bindingBytes("coffeechat/device/v1", approved.GetBinding()), message) ||
			!bytes.Equal(approved.GetAdminSignature(), device.GetAdminSignature()) {
			return nil, ErrAuthState
		}
		return &v1.ApproveEnrollmentResponse{Device: approved}, nil
	}
	if !errors.Is(err, port.ErrNotFound) {
		return nil, err
	}
	record, err := authRead[enrollmentRecord](ctx, tx, "enrollment", binding.GetEnrollmentId())
	if err != nil {
		return nil, err
	}
	if len(record.Proof) == 0 || !bytes.Equal(a.bindingBytes("coffeechat/device/v1", record.Binding), message) {
		return nil, ErrAuthState
	}
	invite, err := authRead[inviteRecord](ctx, tx, "invite", record.InviteHash)
	if err != nil {
		return nil, err
	}
	if len(invite.Redeemed) != 0 {
		return nil, ErrAuthState
	}
	invite.Redeemed = binding.GetEnrollmentId()
	record.Approval = device.GetAdminSignature()
	if err = authWrite(ctx, tx, "invite", record.InviteHash, invite, &invite.Expires); err != nil {
		return nil, err
	}
	// Одобренное устройство может впервые прочитать ответ после истечения инвайта.
	if err = authWrite(ctx, tx, "enrollment", binding.GetEnrollmentId(), record, nil); err != nil {
		return nil, err
	}
	// Persist the binding from the proven request, excluding unknown incoming fields.
	approved = &v1.ApprovedDevice{Binding: record.Binding, AdminSignature: record.Approval}
	err = authWrite(ctx, tx, "device", binding.GetDeviceId(), approved, nil)
	return &v1.ApproveEnrollmentResponse{Device: approved}, err
}

func (a *Auth) GetEnrollmentStatus(ctx context.Context, req *v1.GetEnrollmentStatusRequest) (*v1.GetEnrollmentStatusResponse, error) {
	if len(req.GetEnrollmentId()) != authIDSize || len(req.GetStatusToken()) != authSecretSize {
		return nil, ErrAuthInvalid
	}
	return authResult(ctx, a, func(ctx context.Context, tx port.AuthTx) (*v1.GetEnrollmentStatusResponse, error) {
		record, err := authRead[enrollmentRecord](ctx, tx, "enrollment", req.GetEnrollmentId())
		if err != nil {
			return nil, err
		}
		if subtle.ConstantTimeCompare(record.StatusHash, authHash(req.GetStatusToken())) != 1 {
			return nil, ErrAuthDenied
		}
		res := &v1.GetEnrollmentStatusResponse{Status: record.status(a.now())}
		if len(record.Approval) != 0 {
			res.Device = &v1.ApprovedDevice{Binding: record.Binding, AdminSignature: record.Approval}
		}
		return res, nil
	})
}

func (r enrollmentRecord) status(now time.Time) v1.EnrollmentStatus {
	if len(r.Approval) != 0 {
		return v1.EnrollmentStatus_ENROLLMENT_STATUS_APPROVED
	}
	if !now.Before(r.Expires) {
		return v1.EnrollmentStatus_ENROLLMENT_STATUS_EXPIRED
	}
	if len(r.Proof) != 0 {
		return v1.EnrollmentStatus_ENROLLMENT_STATUS_AWAITING_APPROVAL
	}
	return v1.EnrollmentStatus_ENROLLMENT_STATUS_AWAITING_PROOF
}
