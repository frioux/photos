package runloop

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
)

// Why work was stopped, as context causes.
var (
	errGame       = errors.New("a game started")
	errStaleClaim = errors.New("the Worker no longer has this claim")
	errLeaseEnded = errors.New("the lease ran out")
	errNotStarted = errors.New("not started")
	errShutdown   = errors.New("shutting down")
)

// held is one claimed item the runner is responsible for until it is settled: its
// lease is kept up with Extend, and if it is not done it is given back with Release.
type held struct {
	it     item
	margin time.Duration // kept back from the lease: work that cannot end before it is not started

	mu      sync.Mutex
	until   time.Time
	timer   *time.Timer
	cancel  context.CancelCauseFunc
	settled bool // finished, failed, dropped as stale: nothing to give back
	stale   bool // the Worker said the claim is not current
}

func newHeld(it item, margin time.Duration) *held {
	return &held{it: it, margin: margin, until: time.UnixMilli(it.LeaseUntil)}
}

// context returns the context the item is worked under. It ends when the parent
// does, when the lease is about to run out (leaseMargin before its end, wherever
// Extend has moved it), when the Worker calls the claim stale, or when stop is
// called with a cause.
func (h *held) context(parent context.Context) (context.Context, context.CancelCauseFunc) {
	ctx, cancel := context.WithCancelCause(parent)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cancel = cancel
	switch {
	case h.stale:
		cancel(errStaleClaim)
	case time.Until(h.until) <= h.margin:
		cancel(errLeaseEnded)
	default:
		h.timer = time.AfterFunc(time.Until(h.until)-h.margin, func() { cancel(errLeaseEnded) })
	}
	return ctx, func(cause error) {
		h.mu.Lock()
		if h.timer != nil {
			h.timer.Stop()
		}
		h.mu.Unlock()
		cancel(cause)
	}
}

// extended moves the lease (never earlier).
func (h *held) extended(until time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !until.After(h.until) {
		return
	}
	h.until = until
	if h.timer != nil {
		h.timer.Reset(max(time.Until(until)-h.margin, 0))
	}
}

// markStale records that the Worker answered `stale`: whoever works on the item
// is stopped and nothing is given back.
func (h *held) markStale() {
	h.mu.Lock()
	h.stale, h.settled = true, true
	cancel := h.cancel
	h.mu.Unlock()
	if cancel != nil {
		cancel(errStaleClaim)
	}
}

func (h *held) settle() {
	h.mu.Lock()
	h.settled = true
	if h.timer != nil {
		h.timer.Stop()
	}
	h.mu.Unlock()
}

func (h *held) open() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return !h.settled
}

func (h *held) remaining() time.Duration {
	h.mu.Lock()
	defer h.mu.Unlock()
	return time.Until(h.until)
}

func (h *held) claim() map[string]any {
	if h.it.Kind == "reassign" {
		return map[string]any{"kind": "reassign", "attempt": h.it.Attempt}
	}
	return map[string]any{"kind": h.it.Kind, "photo_id": h.it.PhotoID, "attempt": h.it.Attempt, "version": h.it.Version}
}

// staleEntry is an entry of the `stale` list of Release and Extend.
type staleEntry struct {
	Index   int    `json:"index"`
	Message string `json:"message"`
}

// maxClaims is the most claims one Release or Extend takes.
const maxClaims = 100

// keepAlive extends the leases of the items still open, each time one has used
// half of what a claim gives, until ctx ends. An item the Worker calls stale is
// stopped and forgotten.
func (r *Runner) keepAlive(ctx context.Context, hs []*held) {
	lease := time.Duration(r.cfg.LeaseSeconds) * time.Second
	tick := max(lease/10, 20*time.Millisecond)
	t := time.NewTicker(tick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		var due []*held
		for _, h := range hs {
			if h.open() && h.remaining() < lease/2 {
				due = append(due, h)
			}
		}
		for len(due) > 0 {
			n := min(len(due), maxClaims)
			r.extend(ctx, due[:n])
			due = due[n:]
		}
	}
}

func (r *Runner) extend(ctx context.Context, hs []*held) {
	claims := make([]map[string]any, len(hs))
	for i, h := range hs {
		claims[i] = h.claim()
	}
	var res struct {
		Extended []struct {
			Index      int   `json:"index"`
			LeaseUntil int64 `json:"lease_until"`
		} `json:"extended"`
		Stale []staleEntry `json:"stale"`
	}
	if err := r.cloud.Call(ctx, "Extend", map[string]any{"items": claims, "lease_s": r.cfg.LeaseSeconds}, &res); err != nil {
		if ctx.Err() == nil {
			r.log.Warn("could not extend leases", "items", len(hs), "err", err)
		}
		return
	}
	for _, e := range res.Extended {
		if e.Index >= 0 && e.Index < len(hs) {
			hs[e.Index].extended(time.UnixMilli(e.LeaseUntil))
		}
	}
	for _, s := range res.Stale {
		if s.Index >= 0 && s.Index < len(hs) {
			r.log.Info("a claim went stale while it was worked on", "kind", hs[s.Index].it.Kind, "photo", hs[s.Index].it.PhotoID, "why", s.Message)
			hs[s.Index].markStale()
		}
	}
	r.leasesExtended.Add(int64(len(res.Extended)))
}

// release gives the claims back: at shutdown, when a game starts, and for items
// whose lease ran out before they were started. They can be claimed at once and the
// claim does not count as a try. A stale answer is not an error: someone else
// has the item or it is done. It does not use the loop's contexts, which may be
// over, but a short one of its own.
func (r *Runner) release(hs []*held) {
	var todo []*held
	for _, h := range hs {
		if h.open() {
			todo = append(todo, h)
		}
	}
	for len(todo) > 0 {
		n := min(len(todo), maxClaims)
		chunk := todo[:n]
		todo = todo[n:]
		claims := make([]map[string]any, n)
		for i, h := range chunk {
			claims[i] = h.claim()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		var res struct {
			Released int          `json:"released"`
			Stale    []staleEntry `json:"stale"`
		}
		err := r.cloud.Call(ctx, "Release", map[string]any{"items": claims}, &res)
		cancel()
		if err != nil {
			// The leases run out by themselves, at the cost of a try.
			r.log.Warn("could not give claims back; they will run out", "items", n, "err", err, "conflict", cloud.IsCode(err, "conflict"))
			continue
		}
		for _, h := range chunk {
			h.settle()
		}
		r.log.Info("gave claims back", "released", res.Released, "stale", len(res.Stale))
	}
}
