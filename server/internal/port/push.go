package port

import (
	"context"
	"time"
)

type PushTarget struct {
	Endpoint     string
	P256dh, Auth []byte
}

type PushResult struct {
	Status     int
	RetryAfter time.Duration
}

// Pusher accepts only a transport subscription. It never receives message data.
type Pusher interface {
	SendEmpty(context.Context, PushTarget, time.Duration) (PushResult, error)
}
