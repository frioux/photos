// Package runloop is the runner's work loop: it claims render and faces work
// from the Worker, does it, keeps the embedding mirror, and proposes person
// assignments and clusters, as cloud/RUNNER.md describes.
package runloop

import (
	"context"
	"errors"
	"fmt"
	"image"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/mirror"
)

// Detector finds and embeds the faces of an upright image. One call at a time
// reaches it, since there is one GPU session.
type Detector interface {
	// Model is "name@version", what the Worker records as a photo's face model.
	Model() string
	Detect(img *image.RGBA) ([]faces.Face, faces.Timings, error)
}

// Config is what the loop is told.
type Config struct {
	Kinds        []string // render, faces, reassign: the kinds claimed, in this order
	Batch        int      // items claimed at once (default 8)
	LeaseSeconds int      // lease of a batch (default 900); it must cover the batch
	Workers      int      // items in flight (default 3)
	DataDir      string   // the mirror cache and temporary downloads live here
	StopAfter    int      // when not 0, stop once this many items were claimed and settled
	ClusterAfter int      // new unassigned faces that make a clustering pass worthwhile (default 100)
	ReindexFaces bool     // RequeueFaces for this model at start
	MaxOriginal  int64    // largest original downloaded (default 256 MiB)
	Download     time.Duration
	MinWait      time.Duration // shortest sleep after an empty Claim (default 1 s)
	ReportEvery  time.Duration // fewest seconds between Reports that only differ in what is going on (default 30 s)
	Log          *slog.Logger
}

func (c *Config) defaults() {
	set := func(p *int, v int) {
		if *p == 0 {
			*p = v
		}
	}
	set(&c.Batch, 8)
	set(&c.LeaseSeconds, 900)
	set(&c.Workers, 3)
	set(&c.ClusterAfter, 100)
	if c.MaxOriginal == 0 {
		c.MaxOriginal = 256 << 20
	}
	if c.Download == 0 {
		c.Download = 15 * time.Minute
	}
	if c.MinWait == 0 {
		c.MinWait = time.Second
	}
	if c.ReportEvery == 0 {
		c.ReportEvery = 30 * time.Second
	}
}

// Runner is the loop's state.
type Runner struct {
	cfg   Config
	cloud *cloud.Client
	det   Detector
	log   *slog.Logger
	mir   *mirror.Mirror

	gpu sync.Mutex    // one detection at a time
	cpu chan struct{} // decoding and rendering, which are heavy in memory

	claimed         int
	pending         []int64   // faces stored and not yet assigned
	reassignDue     time.Time // when a reassign pass becomes claimable, if one is wanted
	newSinceCluster int
	lastSave        time.Time
	rep             reporter
	phase           atomic.Value // string
	working         sync.Map     // kind -> *atomic.Int64
}

// New makes a Runner. det may be nil when only render is done.
func New(cfg Config, c *cloud.Client, det Detector) (*Runner, error) {
	cfg.defaults()
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	if cfg.DataDir == "" {
		return nil, errors.New("no data dir")
	}
	for _, k := range cfg.Kinds {
		switch k {
		case "render":
		case "faces", "reassign":
			if det == nil {
				return nil, fmt.Errorf("kind %s needs a face model", k)
			}
		default:
			return nil, fmt.Errorf("unknown kind %q (render, faces, reassign)", k)
		}
	}
	if len(cfg.Kinds) == 0 {
		return nil, errors.New("no kinds to do")
	}
	r := &Runner{cfg: cfg, cloud: c, det: det, log: cfg.Log, cpu: make(chan struct{}, min(2, cfg.Workers))}
	r.phase.Store("idle")
	return r, nil
}

func (r *Runner) has(kind string) bool { return slices.Contains(r.cfg.Kinds, kind) }

func (r *Runner) tmpDir() string { return filepath.Join(r.cfg.DataDir, "tmp") }

// Run works until soft is done (finishing what is in flight, for as long as
// hard allows), or until StopAfter items have been settled.
func (r *Runner) Run(soft, hard context.Context) error {
	if err := os.RemoveAll(r.tmpDir()); err != nil {
		return err
	}
	if err := os.MkdirAll(r.tmpDir(), 0o755); err != nil {
		return err
	}
	defer os.RemoveAll(r.tmpDir())

	serveCtx, stopServe := context.WithCancel(hard)
	var served sync.WaitGroup
	served.Add(1)
	go func() { defer served.Done(); r.cloud.Serve(serveCtx) }()
	defer func() { stopServe(); served.Wait() }()

	if r.det != nil {
		var note string
		r.mir, note = mirror.Open(filepath.Join(r.cfg.DataDir, "faces-mirror.bin"), r.det.Model())
		if note != "" {
			r.log.Warn(note)
			if !r.cfg.ReindexFaces {
				r.log.Warn("if the face model changed, run once with -reindex-faces so that the Worker's faces are made again with it")
			}
		}
		r.log.Info("face mirror", "faces", r.mir.Len(), "model", r.det.Model())
		defer func() {
			if err := r.mir.Save(); err != nil {
				r.log.Warn("saving the face cache", "err", err)
			}
		}()
		if r.cfg.ReindexFaces {
			var res struct {
				Requeued int `json:"requeued"`
			}
			if err := r.cloud.Call(hard, "RequeueFaces", map[string]any{"model": r.det.Model()}, &res); err != nil {
				return fmt.Errorf("-reindex-faces: %w", err)
			}
			r.log.Info("requeued faces made by another model", "photos", res.Requeued)
			if res.Requeued > 0 {
				r.mir.SetReindexing(true)
			}
		}
	}
	r.lastSave = time.Now()
	return r.loop(soft, hard)
}

func (r *Runner) loop(soft, hard context.Context) error {
	backoff := time.Second
	synced := false
	probe := r.has("reassign") // ask for a reassign pass at start, on a wake, and when one falls due
	for soft.Err() == nil {
		if r.cfg.StopAfter > 0 && r.claimed >= r.cfg.StopAfter {
			r.log.Info("stopping: the item limit was reached", "items", r.claimed)
			return nil
		}
		if r.mir != nil && !synced {
			if err := r.syncMirror(hard); err != nil {
				if !r.retryAfter(soft, &backoff, "syncing faces", err) {
					return nil
				}
				continue
			}
			synced = true
		}
		// A wake that came while busy is answered by this round's Claims.
		select {
		case <-r.cloud.Wake():
			probe = r.has("reassign")
		default:
		}
		if !r.reassignDue.IsZero() && !time.Now().Before(r.reassignDue) {
			probe = true
		}
		if probe && !r.mir.Reindexing() {
			probe = false
			if err := r.claimReassign(soft, hard); err != nil {
				if !r.retryAfter(soft, &backoff, "claiming a reassign pass", err) {
					return nil
				}
				probe = true
				continue
			}
		}
		var work []string
		for _, k := range r.cfg.Kinds {
			if k != "reassign" {
				work = append(work, k)
			}
		}
		var res claimResult
		if len(work) > 0 {
			limit := r.cfg.Batch
			if r.cfg.StopAfter > 0 {
				limit = min(limit, r.cfg.StopAfter-r.claimed)
			}
			args := map[string]any{"kinds": work, "limit": limit, "lease_s": r.cfg.LeaseSeconds}
			if err := r.cloud.Call(hard, "Claim", args, &res); err != nil {
				if !r.retryAfter(soft, &backoff, "claiming", err) {
					return nil
				}
				continue
			}
		}
		backoff = time.Second
		if len(res.Items) > 0 {
			r.claimed += len(res.Items)
			r.runBatch(soft, hard, res.Items)
			if err := r.afterBatch(soft, hard); err != nil {
				r.log.Warn("after a batch", "err", err)
				synced = false
			}
			continue
		}
		if err := r.idle(soft, hard, res.NextAt); err != nil {
			r.log.Warn("while idle", "err", err)
			synced = false
		}
		r.waitFor(soft, res.NextAt)
	}
	return nil
}

type claimResult struct {
	Items  []item `json:"items"`
	NextAt *int64 `json:"next_at"`
}

// retryAfter sleeps out a failure, doubling the wait up to a minute; false means stop.
func (r *Runner) retryAfter(soft context.Context, backoff *time.Duration, what string, err error) bool {
	if soft.Err() != nil {
		return false
	}
	level := slog.LevelWarn
	if cloud.IsCode(err, "unauthorized") {
		level = slog.LevelError
	}
	r.log.Log(soft, level, "failed; will retry", "while", what, "err", err, "in", *backoff)
	select {
	case <-soft.Done():
		return false
	case <-time.After(*backoff):
	}
	*backoff = min(*backoff*2, time.Minute)
	return true
}

// waitFor sleeps until a wake, next_at, or the time a held-back Report is due:
// never a poll.
func (r *Runner) waitFor(soft context.Context, nextAt *int64) {
	var timer <-chan time.Time
	var t *time.Timer
	if nextAt != nil {
		t = time.NewTimer(max(time.Until(time.UnixMilli(*nextAt)), r.cfg.MinWait))
		timer = t.C
	}
	var dueTimer <-chan time.Time
	if !r.reassignDue.IsZero() {
		dt := time.NewTimer(max(time.Until(r.reassignDue), r.cfg.MinWait))
		defer dt.Stop()
		dueTimer = dt.C
	}
	var repTimer <-chan time.Time
	if d, ok := r.rep.due(); ok {
		rt := time.NewTimer(max(d, 0))
		defer rt.Stop()
		repTimer = rt.C
	}
	if t != nil {
		defer t.Stop()
	}
	for {
		select {
		case <-soft.Done():
			return
		case <-r.cloud.Wake():
			return
		case <-timer:
			return
		case <-dueTimer:
			return
		case <-repTimer:
			r.sendReport(soft)
			repTimer = nil
		}
	}
}

// idle is what is done when nothing was claimable: sending a held-back Report,
// and the library-wide passes that wait for it.
func (r *Runner) idle(soft, hard context.Context, nextAt *int64) error {
	r.sendReport(hard)
	if r.mir == nil || !r.has("faces") {
		return nil
	}
	if r.mir.Reindexing() {
		if nextAt != nil {
			return nil // the queue has not drained
		}
		r.log.Info("the faces queue has drained after -reindex-faces: assigning everything again")
		r.mir.SetReindexing(false)
		return r.reassignAll(hard)
	}
	if r.newSinceCluster > 0 && (r.newSinceCluster >= r.cfg.ClusterAfter || nextAt == nil) {
		r.setPhase(hard, "clustering")
		defer r.setPhase(hard, "idle")
		if err := r.syncMirror(hard); err != nil {
			return err
		}
		return r.clusterUnassigned(hard)
	}
	r.saveMirror(false)
	return nil
}

func (r *Runner) setPhase(ctx context.Context, p string) {
	r.phase.Store(p)
	r.sendReport(ctx)
}

func (r *Runner) saveMirror(force bool) {
	if r.mir == nil || (!force && time.Since(r.lastSave) < time.Minute) {
		return
	}
	if err := r.mir.Save(); err != nil {
		r.log.Warn("saving the face cache", "err", err)
	}
	r.lastSave = time.Now()
}

// syncMirror is PullFaces from the watermark until there is no more.
func (r *Runner) syncMirror(ctx context.Context) error {
	before := r.mir.Len()
	t0 := time.Now()
	err := r.mir.Sync(ctx, func(ctx context.Context, since string, limit int, emb bool) (mirror.Page, error) {
		var p mirror.Page
		err := r.cloud.Call(ctx, "PullFaces", map[string]any{"since": since, "limit": limit, "embeddings": emb}, &p)
		return p, err
	})
	if err != nil {
		return err
	}
	if n := r.mir.Len(); n != before || time.Since(t0) > 2*time.Second {
		r.log.Info("face mirror synced", "faces", n, "was", before, "ms", time.Since(t0).Milliseconds())
	}
	return nil
}
