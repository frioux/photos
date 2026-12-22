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
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/mirror"
	"github.com/frioux/photos/runner/internal/selfupdate"
)

// Detector finds and embeds the faces of an upright image. One call at a time
// reaches it, since there is one GPU session.
type Detector interface {
	// Model is "name@version", what the Worker records as a photo's face model.
	Model() string
	Detect(img *image.RGBA) ([]faces.Face, faces.Timings, error)
}

// Embedder turns an upright image into its embedding, which the classifier of clutter learns from.
type Embedder interface {
	// Model is "name@version", stored with each embedding.
	Model() string
	// Embed returns the L2-normalised embedding.
	Embed(img *image.RGBA) ([]float32, error)
}

// DefaultMergeThreshold is the similarity score (see cluster.Similarities) at which an automatic merge is
// proposed. See the README for how it was chosen.
const DefaultMergeThreshold = 0.62

// Config is what the loop is told.
type Config struct {
	Kinds        []string // render, video, locate, faces, embed, reassign: the kinds claimed, in this order
	Embedder     Embedder // needed by the embed kind
	Batch        int      // items claimed at once (default 8)
	LeaseSeconds int      // lease of a batch (default 900); it must cover the batch
	Workers      int      // items in flight (default 3)
	DataDir      string   // the mirror cache and temporary downloads live here
	StopAfter    int      // when not 0, stop once this many items were claimed and settled
	ClusterAfter int      // new unassigned faces that make a clustering pass worthwhile (default 100)
	ReindexFaces bool     // RequeueFaces for this model at start
	// SimilarityAfter is the fewest new faces that make a comparison of people worthwhile in the middle of a
	// backfill (default 500; a big library waits for a tenth of its size).
	SimilarityAfter int
	// MergeThreshold is the score at which two people are proposed for an automatic merge (default 0.62; above 1 never).
	MergeThreshold float32
	Similarity     cluster.SimOptions
	// Window and DupSim are the same-time and same-photo rules (cluster.Constraints); zero turns each off. The
	// command line defaults are cluster.DefaultWindow and cluster.DefaultDupSim.
	Window time.Duration
	DupSim float32
	// ClusterK and ClusterMinSim are the neighbours and the weakest link of clustering (zero: the defaults of
	// cluster.ClusterConstrained; the command line defaults are cluster.DefaultClusterK and DefaultClusterMinSim).
	ClusterK      int
	ClusterMinSim float32
	// YieldToGames stops claiming, and gives back what is held, while a Steam game runs (Linux).
	YieldToGames bool
	GameProc     string        // where /proc is (default /proc on Linux; tests give their own)
	GamePoll     time.Duration // how often to look (default 3 s)
	MaxOriginal  int64         // largest original downloaded (default 256 MiB)
	Download     time.Duration
	LeaseMargin  time.Duration // kept back from a lease (default 3 s)
	MinWait      time.Duration // shortest sleep after an empty Claim (default 1 s)
	ReportEvery  time.Duration // fewest seconds between Reports that only differ in what is going on (default 30 s)
	// Inhibit makes the command that holds a sleep inhibitor for as long as it runs (see SystemdInhibit);
	// nil holds none. The machine is kept awake while the runner works and AwakeLinger after.
	// Source is the id of the source this binary was built from, "" when unknown (a dev build). Update, when not nil,
	// installs the source with the id it is given when the Worker wants another (see internal/selfupdate): the loop
	// then claims nothing more, lets what is in flight finish, calls it, and returns so that the process is
	// restarted. An update that fails is reported once, and that id is not tried again by this process.
	Source      string
	Update      func(ctx context.Context, id string) error
	Inhibit     func() *exec.Cmd
	AwakeLinger time.Duration // default 1 minute
	AwakeRetry  time.Duration // before the inhibitor is started again if it ended or would not start (default 5 s)
	Log         *slog.Logger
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
	set(&c.SimilarityAfter, 500)
	if c.MergeThreshold == 0 {
		c.MergeThreshold = DefaultMergeThreshold
	}
	if c.MaxOriginal == 0 {
		c.MaxOriginal = 256 << 20
	}
	if c.Download == 0 {
		c.Download = 15 * time.Minute
	}
	if c.LeaseMargin == 0 {
		c.LeaseMargin = defaultLeaseMargin
	}
	if c.MinWait == 0 {
		c.MinWait = time.Second
	}
	if c.AwakeLinger == 0 {
		c.AwakeLinger = defaultAwakeLinger
	}
	if c.AwakeRetry == 0 {
		c.AwakeRetry = defaultAwakeRetry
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

	claimed           int
	pending           []int64 // faces stored and not yet assigned
	newSinceCluster   int
	clusterCursor     int64 // the last face id of the clustering window before
	mirrorReset       bool  // the cache was thrown away and no sync has worked since
	clusterMore       bool  // the sweep of the unassigned faces has windows left
	newSinceSim       int
	lastSimilarity    time.Time
	simDuration       time.Duration
	lastGeneration    int64
	lastSave          time.Time
	repSent           map[int64]uint64 // person -> fingerprint of the faces last sent with Representatives
	noRepresentatives bool             // the Worker answered that it has no Representatives
	noPeople          bool             // the Worker answered that it has no PullPeople
	drained           bool             // the last Claim of work found nothing waiting for anything
	pendingReassign   bool             // faces of two models were held: place everything again once the old ones are gone
	rep               reporter
	failedUpdate      *updateFailure // the source this process could not install, and why
	phase             atomic.Value   // string
	working           sync.Map       // kind -> *atomic.Int64

	hintMu     sync.Mutex
	reassignOK bool // the Worker's reassign_ready of the latest Claim or Report
	autoMerge  bool // its auto_merge
	readyTries int  // consecutive times reassign_ready was true and no pass came
	refused    map[[2]int64]string
	merges     struct {
		proposed, applied int
		refused           map[string]int
	}

	awake          *awake
	playing        atomic.Bool
	resume         chan struct{} // a game started or ended
	games          games
	leasesExtended atomic.Int64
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
		case "render", "video", "locate":
		case "embed":
			if cfg.Embedder == nil {
				return nil, errors.New("kind embed needs an image embedding model")
			}
		case "faces", "reassign":
			if det == nil {
				return nil, fmt.Errorf("kind %s needs a face model", k)
			}
		default:
			return nil, fmt.Errorf("unknown kind %q (render, video, locate, faces, embed, reassign)", k)
		}
	}
	if len(cfg.Kinds) == 0 {
		return nil, errors.New("no kinds to do")
	}
	r := &Runner{cfg: cfg, cloud: c, det: det, log: cfg.Log, cpu: make(chan struct{}, min(2, cfg.Workers)), resume: make(chan struct{}, 1)}
	r.awake = newAwake(cfg.Inhibit, cfg.AwakeLinger, cfg.AwakeRetry, cfg.Log)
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
	served.Add(1)
	go func() { defer served.Done(); r.awake.run(serveCtx) }()
	defer func() { stopServe(); served.Wait() }()

	r.startGames(serveCtx)
	if r.det != nil {
		var note string
		r.mir, note = mirror.Open(filepath.Join(r.cfg.DataDir, "faces-mirror.bin"), r.det.Model())
		if note != "" {
			r.log.Warn(note)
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
			r.pendingReassign = r.pendingReassign || res.Requeued > 0
		}
	}
	r.lastSave = time.Now()
	if r.cfg.Update != nil {
		r.sendReport(hard) // the Worker answers with the source it wants, which the loop looks at before claiming
	}
	return r.loop(soft, hard)
}

func (r *Runner) loop(soft, hard context.Context) error {
	backoff, idleBackoff := time.Second, time.Second
	synced := false
	for soft.Err() == nil {
		if r.cfg.StopAfter > 0 && r.claimed >= r.cfg.StopAfter {
			r.log.Info("stopping: the item limit was reached", "items", r.claimed)
			return nil
		}
		if r.pauseForGame(soft) {
			continue
		}
		// A wake that came while busy is answered by this round: its look at the source wanted, and its Claim.
		select {
		case <-r.cloud.Wake():
		default:
		}
		// After the game: a build is not run beside one.
		if r.updated(soft) {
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
			// What is owed to clustering is only in memory: a restart between a batch's faces being stored and
			// its pass leaves faces nobody placed and nothing to say so. Each process sweeps once.
			if r.newSinceCluster == 0 && len(r.mir.Unassigned()) > 0 {
				r.newSinceCluster = 1
			}
			r.warnForeign()
			r.logPeople()
		}
		// reassign comes first, so that the pass is not starved by a long queue. Including it in every
		// Claim is what makes next_at say when its quiet period ends, and costs no call of its own.
		var kinds []string
		for _, k := range r.cfg.Kinds {
			if k == "reassign" {
				kinds = append([]string{k}, kinds...)
			} else {
				kinds = append(kinds, k)
			}
		}
		limit := r.cfg.Batch
		if r.cfg.StopAfter > 0 {
			limit = min(limit, r.cfg.StopAfter-r.claimed)
		}
		var res claimResult
		args := map[string]any{"kinds": kinds, "limit": limit, "lease_s": r.cfg.LeaseSeconds}
		if err := r.cloud.Call(hard, "Claim", args, &res); err != nil {
			if !r.retryAfter(soft, &backoff, "claiming", err) {
				return nil
			}
			continue
		}
		backoff = time.Second
		r.setHints(res.ReassignReady, res.AutoMerge)
		r.cloud.SetSource(res.Source)
		if len(res.Items) > 0 {
			r.drained = false
			r.hintMu.Lock()
			r.readyTries = 0
			r.hintMu.Unlock()
			r.claimed += len(res.Items)
			// The machine is kept awake only with work in hand: asking for some (which a wake that turns out to be
			// about nothing, or a reconnect, also leads to) does not hold it, or an idle runner would never let it sleep.
			r.awake.set(true)
			r.runBatch(soft, hard, res.Items)
			if err := r.afterBatch(soft, hard); err != nil {
				r.log.Warn("after a batch", "err", err)
				synced = false
			}
			continue
		}
		if err := r.idle(soft, hard, res.NextAt); err != nil {
			synced = false
			// Its own backoff: the Claim before each try succeeds and resets the other.
			if !r.retryAfter(soft, &idleBackoff, "an idle pass", err) {
				return nil
			}
			continue
		}
		idleBackoff = time.Second
		if r.reassignReady() {
			continue // the Worker says a pass can be had now (a Report said so while idle)
		}
		// A next_at that is near (the quiet period of a reassign, a lease) is worked until, awake: the
		// Worker wakes the machine for new work, not for a time it already told us.
		r.awake.set(res.NextAt != nil && time.Until(time.UnixMilli(*res.NextAt)) <= shortWait)
		r.waitFor(soft, res.NextAt)
	}
	return nil
}

type claimResult struct {
	Items         []item `json:"items"`
	NextAt        *int64 `json:"next_at"`
	ReassignReady bool   `json:"reassign_ready"`
	AutoMerge     bool   `json:"auto_merge"`
	Source        string `json:"source"`
}

// updateFailure is an update that did not work, as a Report says it.
type updateFailure struct{ Source, Error string }

// updated is the update step at the top of each round, when nothing is in flight: if the Worker wants other code than
// this binary's, it installs it and says true (the loop ends and the process is restarted by its supervisor). A
// failure is recorded and reported, and the runner goes on with the code it has.
func (r *Runner) updated(soft context.Context) bool {
	if r.cfg.Update == nil {
		return false
	}
	wanted, failed := r.cloud.Source(), ""
	if r.failedUpdate != nil {
		failed = r.failedUpdate.Source
	}
	if !selfupdate.Wanted(r.cfg.Source, wanted, failed) {
		return false
	}
	r.log.Info("the Worker has other runner code: updating", "have", r.cfg.Source[:min(12, len(r.cfg.Source))], "wanted", wanted[:min(12, len(wanted))])
	r.awake.set(true)
	r.setPhase(soft, "updating")
	err := r.cfg.Update(soft, wanted)
	if err == nil {
		r.log.Info("updated: exiting so that the new runner starts")
		return true
	}
	if soft.Err() != nil {
		return false
	}
	msg := err.Error()
	if len(msg) > 300 {
		msg = msg[:300]
	}
	r.failedUpdate = &updateFailure{wanted, msg}
	r.log.Error("the update failed; going on with the old runner", "err", err)
	r.setPhase(soft, "idle")
	return false
}

func (r *Runner) setHints(ready, autoMerge bool) {
	r.hintMu.Lock()
	defer r.hintMu.Unlock()
	r.reassignOK, r.autoMerge = ready, autoMerge
}

// reassignReady reports whether the Worker said (on a Report, since the Claim that came
// back empty said otherwise) that a reassign pass can be claimed now. It gives up after
// two tries in a row, so that a Worker that keeps saying so cannot make the loop spin.
func (r *Runner) reassignReady() bool {
	r.hintMu.Lock()
	defer r.hintMu.Unlock()
	if !r.has("reassign") || !r.reassignOK {
		r.readyTries = 0
		return false
	}
	r.readyTries++
	return r.readyTries <= 2
}

// warnForeign says what a runner started with another model sees: the Worker's faces are
// of the old model, none can be compared, and nothing happens until they are made again.
func (r *Runner) warnForeign() {
	if r.mir == nil || r.mir.Foreign() == 0 || r.cfg.ReindexFaces {
		return
	}
	r.log.Warn("the Worker holds faces made by another face model; they are not compared with this model's. Run once with -reindex-faces to have them made again", "other", r.mir.Foreign(), "model", r.mir.Model())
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
	r.awake.set(false) // nothing can be done until the Worker answers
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
		case <-r.resume:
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
	r.drained = nextAt == nil
	r.sendReport(hard)
	if r.mir == nil || !r.has("faces") || r.playing.Load() {
		return nil
	}
	if r.pendingReassign && (r.mir.Foreign() == 0 || r.drained) {
		r.log.Info("the faces made by the other model are replaced: assigning everything again")
		r.awake.set(true)
		hctx, stop := r.heavyCtx(hard)
		defer stop()
		// The flag stays up until a pass has gone through, so a failed or interrupted one is tried again at
		// the next idle (which comes after a wait, not at once).
		err := causeOf(hctx, r.reassignAll(hctx))
		if err == nil {
			r.pendingReassign = false
		}
		return r.yielded(err)
	}
	if (r.newSinceCluster > 0 && (r.newSinceCluster >= r.cfg.ClusterAfter || nextAt == nil)) || (r.clusterMore && nextAt == nil) {
		r.awake.set(true)
		defer r.setPhase(hard, "idle")
		if err := r.syncMirror(hard); err != nil {
			return err
		}
		// One window of a long sweep per pass; the sweep goes on until its last window, then ends.
		for {
			if err := r.yielded(r.clusterAndCompare(hard, "clustering")); err != nil {
				return err
			}
			if !r.clusterMore || !r.drained || r.playing.Load() || hard.Err() != nil {
				return nil
			}
		}
	}
	r.saveMirror(false)
	return nil
}

func (r *Runner) setPhase(ctx context.Context, p string) {
	r.phase.Store(p)
	r.sendReport(ctx)
}

// saveEvery is how often the face cache is rewritten at most; it is disposable, and Run saves it at exit.
const saveEvery = 10 * time.Minute

func (r *Runner) saveMirror(force bool) {
	if r.mir == nil || (!force && time.Since(r.lastSave) < saveEvery) {
		return
	}
	if err := r.mir.Save(); err != nil {
		r.log.Warn("saving the face cache", "err", err)
	}
	r.lastSave = time.Now()
}

// syncPeople is PullPeople (who is named, who is hidden), if the Worker has it: RUNNER.md does not yet, and
// then the runner makes do with the faces a user placed.
func (r *Runner) syncPeople(ctx context.Context) error {
	if r.noPeople {
		return nil
	}
	err := r.mir.SyncPeople(ctx, func(ctx context.Context, since string, limit int) (mirror.PeoplePage, error) {
		var p mirror.PeoplePage
		err := r.cloud.Call(ctx, "PullPeople", map[string]any{"since": since, "limit": limit}, &p)
		return p, err
	})
	if cloud.IsCode(err, "invalid") {
		r.noPeople = true
		r.log.Warn("the Worker has no PullPeople: names and hidden people are unknown, so a person counts as placed only if a user placed a face in them (see the README)", "err", err)
		return nil
	}
	return err
}

// syncMirror is PullFaces from the watermark until there is no more. An error that waiting will not cure (a
// watermark the Worker no longer accepts, say) means the cache is at fault, and it is disposable: it is thrown
// away and pulled again from empty, once until a sync works. Unauthorized is the token's fault, not the cache's.
func (r *Runner) syncMirror(ctx context.Context) error {
	before := r.mir.Len()
	t0 := time.Now()
	pull := func(ctx context.Context, since string, limit int, emb bool) (mirror.Page, error) {
		var p mirror.Page
		err := r.cloud.Call(ctx, "PullFaces", map[string]any{"since": since, "limit": limit, "embeddings": emb}, &p)
		return p, err
	}
	err := r.mir.Sync(ctx, pull)
	if err != nil && !cloud.Temporary(err) && !cloud.IsCode(err, "unauthorized") && !r.mirrorReset {
		r.log.Warn("the Worker refused the face cache's place; pulling every face again", "err", err)
		r.mirrorReset = true
		r.mir.Reset()
		err = r.mir.Sync(ctx, pull)
	}
	if err != nil {
		return err
	}
	r.mirrorReset = false
	if err := r.syncPeople(ctx); err != nil {
		return err
	}
	if n := r.mir.Len(); n != before || time.Since(t0) > 2*time.Second {
		r.log.Info("face mirror synced", "faces", n, "was", before, "ms", time.Since(t0).Milliseconds())
	}
	return nil
}

// logPeople says what the mirror holds, once at start: how many people, and how many of them have a face a
// user placed (the anchors, see cluster.Assigned).
func (r *Runner) logPeople() {
	assigned, movable := r.mir.Assigned(), r.mir.Movable()
	people, anchored := peopleOf(assigned)
	user := 0
	for _, a := range assigned {
		if a.Anchor {
			user++
		}
	}
	r.log.Info("people held", "people", len(people), "with_a_user_placed_face", len(anchored), "faces_of_those", user, "movable_faces", len(movable), "models_other", r.mir.Foreign())
}
