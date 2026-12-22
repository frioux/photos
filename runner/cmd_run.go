package main

import (
	"bufio"
	"cmp"
	"context"
	"fmt"
	"image"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/runloop"
	"github.com/frioux/photos/runner/internal/selfupdate"
	"github.com/frioux/photos/runner/internal/siglip"
	"github.com/frioux/photos/runner/internal/video"
)

// detector adapts a face engine to the run loop. The engine is loaded when first used and can be
// unloaded (with -yield-to-games, so that a game has the GPU) and loaded again when work resumes.
type detector struct {
	model string
	load  func() (*faces.Engine, error)

	mu sync.Mutex
	e  *faces.Engine
}

func (d *detector) Model() string { return d.model }

func (d *detector) Detect(img *image.RGBA) ([]faces.Face, faces.Timings, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.e == nil {
		e, err := d.load()
		if err != nil {
			return nil, faces.Timings{}, err
		}
		d.e = e
	}
	return d.e.Detect(img)
}

// Unload lets go of the models (and the GPU memory); the next Detect loads them again.
func (d *detector) Unload() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.e != nil {
		d.e.Close()
		d.e = nil
	}
}

// The image embedding model set.
const embedModel = "siglip2_base"

// embedder adapts the SigLIP engine to the run loop; like detector it can be unloaded and loads again when used.
type embedder struct {
	model string
	load  func() (*siglip.Engine, error)

	mu sync.Mutex
	e  *siglip.Engine
}

func (d *embedder) Model() string { return d.model }

func (d *embedder) Embed(img *image.RGBA) ([]float32, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.e == nil {
		e, err := d.load()
		if err != nil {
			return nil, err
		}
		d.e = e
	}
	v, _, err := d.e.EmbedImage(img)
	return v, err
}

// Unload lets go of the model (and the GPU memory); the next Embed loads it again.
func (d *embedder) Unload() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.e != nil {
		d.e.Close()
		d.e = nil
	}
}

// checkClaimFlags refuses what the Worker's Claim refuses (1 to 100 items, a lease of 60 to 3600 s),
// which the runner would otherwise retry forever, and fewer than one worker, which it cannot run with.
func checkClaimFlags(batch, lease, workers int) error {
	if batch < 1 || batch > 100 {
		return fmt.Errorf("-batch %d: the Worker claims 1 to 100 items at once", batch)
	}
	if lease < 60 || lease > 3600 {
		return fmt.Errorf("-lease %d: the Worker leases for 60 to 3600 seconds", lease)
	}
	if workers < 1 {
		return fmt.Errorf("-workers %d: at least one item must be in flight", workers)
	}
	return nil
}

func cmdRun(ctx context.Context, args []string) error {
	var c common
	fs := newFlags("run", &c)
	cloudURL := fs.String("cloud", "", "the Worker's base URL ($PHOTOS_CLOUD)")
	kinds := fs.String("kinds", "render,video,locate,faces,embed,reassign", "kinds of work to do (video and locate need ffmpeg and ffprobe with libx264, and embed its model; each is left out with a warning when that is missing)")
	faceModel := fs.String("faces", "buffalo_l", "face model set ("+strings.Join(faces.Names(), ", ")+")")
	batch := fs.Int("batch", 8, "items claimed at once")
	lease := fs.Int("lease", 900, "seconds a claimed batch is leased for (60 to 3600); it must cover the batch")
	workers := fs.Int("workers", 3, "items in flight at once (detection itself is one at a time)")
	stopAfter := fs.Int("stop-after", 0, "stop once this many items have been claimed and settled (0: never)")
	clusterAfter := fs.Int("cluster-after", 100, "new unassigned faces that start a clustering pass when idle")
	similarityAfter := fs.Int("similarity-after", 500, "new faces that make comparing people worthwhile in the middle of a long backfill (a big library waits for a tenth of its size)")
	mergeAt := fs.Float64("merge-threshold", float64(runloop.DefaultMergeThreshold), "similarity score (0..1) at which two people are proposed for an automatic merge; above 1 never merges")
	windowDays := fs.Float64("window", cluster.DefaultWindow.Hours()/24, "days within which faces count as evidence for each other (assignment, clustering, merges); 0 turns the same-time rule off")
	dupSim := fs.Float64("dup-sim", cluster.DefaultDupSim, "cosine from which two faces of one photo are one face (a mirror, a photo of a photo); under it they are different people. 0 turns the same-photo rule off")
	clusterK := fs.Int("cluster-k", cluster.DefaultClusterK, "neighbours of each face considered when clustering unassigned faces")
	clusterMinSim := fs.Float64("cluster-minsim", cluster.DefaultClusterMinSim, "smallest cosine of a link between two faces when clustering")
	yield := fs.Bool("yield-to-games", false, "claim nothing and give back what is held while a Steam game runs (Linux), like podpipes")
	keepAwake := fs.Bool("keep-awake", true, "hold a systemd sleep inhibitor (systemd-inhibit) while working and a minute after; does nothing where there is none")
	reindex := fs.Bool("reindex-faces", false, "ask the Worker to redo the faces made by any other model (RequeueFaces), once, at start")
	maxMB := fs.Int("max-original-mb", 256, "largest original to download, in MiB")
	selfUpdate := fs.Bool("self-update", false, "when the Worker carries other runner code than this binary's, build and install it, then exit so that the supervisor (systemd) starts it (Linux; only for a binary stamped with a source id)")
	grace := fs.Duration("grace", time.Minute, "after SIGINT or SIGTERM, how long items in flight may finish")
	verbose := fs.Bool("v", false, "debug logging")
	if _, err := parse(fs, args); err != nil {
		return err
	}
	if err := checkClaimFlags(*batch, *lease, *workers); err != nil {
		return err
	}
	if *windowDays < 0 || *dupSim < 0 || *dupSim > 1 || *clusterK < 1 || *clusterMinSim <= 0 || *clusterMinSim >= 1 {
		return fmt.Errorf("-window must be 0 or more, -dup-sim 0 to 1, -cluster-k 1 or more and -cluster-minsim between 0 and 1")
	}
	loadEnvFile()
	base, token := *cloudURL, os.Getenv("PHOTOS_RUNNER_TOKEN")
	if base == "" {
		base = os.Getenv("PHOTOS_CLOUD")
	}
	if base == "" || token == "" {
		return fmt.Errorf("set PHOTOS_CLOUD and PHOTOS_RUNNER_TOKEN (or put them in ~/.config/photos/env)")
	}
	level := slog.LevelInfo
	if *verbose {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	client, err := cloud.New(base, token, cloud.Options{}, log)
	if err != nil {
		return err
	}
	cfg := runloop.Config{
		Kinds: kindsWithTools(splitList(*kinds), video.Available, log), Batch: *batch, LeaseSeconds: *lease, Workers: *workers, DataDir: c.dataDir,
		StopAfter: *stopAfter, ClusterAfter: *clusterAfter, ReindexFaces: *reindex,
		SimilarityAfter: *similarityAfter, MergeThreshold: float32(*mergeAt), YieldToGames: *yield,
		Window: time.Duration(*windowDays * float64(24*time.Hour)), DupSim: float32(*dupSim), ClusterK: *clusterK, ClusterMinSim: float32(*clusterMinSim),
		MaxOriginal: int64(*maxMB) << 20, Log: log,
	}
	if *keepAwake {
		if cfg.Inhibit = runloop.SystemdInhibit(); cfg.Inhibit == nil {
			log.Info("no systemd-inhibit on the PATH: the machine is not kept from sleeping while the runner works")
		}
	}
	cfg.Source = sourceID
	if *selfUpdate {
		exe, err := os.Executable()
		if err == nil {
			exe, err = filepath.EvalSymlinks(exe)
		}
		if err != nil {
			return fmt.Errorf("-self-update: %w", err)
		}
		if sourceID == "" {
			log.Warn("-self-update: this binary has no source id (it was not built by deploy-linux.sh or by an update), so it never updates")
		}
		u := &selfupdate.Updater{Root: filepath.Dir(exe), UnitDir: filepath.Join(configDir(), "systemd", "user"), Fetch: client.GetSource, Log: log}
		cfg.Update = u.Update
	}
	if slices.Contains(cfg.Kinds, "embed") {
		load := func() (*siglip.Engine, error) {
			if err := c.initORT(); err != nil {
				return nil, err
			}
			return siglip.LoadVision(ctx, c.store(), embedModel)
		}
		if eng, err := load(); err != nil {
			// The model is a download on first use: without it everything else goes on, and a restart tries again.
			log.Warn("not doing image embeddings; everything else goes on", "err", err)
			cfg.Kinds = slices.DeleteFunc(slices.Clone(cfg.Kinds), func(k string) bool { return k == "embed" })
		} else {
			log.Info("image embedding model loaded", "model", eng.Model, "provider", eng.Provider)
			e := &embedder{model: eng.Model + "@" + eng.Version, e: eng}
			e.load = func() (*siglip.Engine, error) {
				log.Info("loading the image embedding model again")
				return load()
			}
			defer e.Unload()
			cfg.Embedder = e
		}
	}
	var det runloop.Detector
	for _, k := range cfg.Kinds {
		if k == "faces" || k == "reassign" {
			if err := c.initORT(); err != nil {
				return err
			}
			eng, err := faces.Load(ctx, c.store(), *faceModel, faces.Options{})
			if err != nil {
				return err
			}
			log.Info("face model loaded", "model", eng.Model, "recognition", eng.Provider, "detection", eng.DetProv)
			d := &detector{model: eng.Model + "@" + eng.Version, e: eng}
			d.load = func() (*faces.Engine, error) {
				log.Info("loading the face model again")
				return faces.Load(ctx, c.store(), *faceModel, faces.Options{})
			}
			defer d.Unload()
			det = d
			break
		}
	}
	r, err := runloop.New(cfg, client, det)
	if err != nil {
		return err
	}
	// ctx (cancelled by SIGINT or SIGTERM) stops claiming; what is in flight has the grace period to finish.
	hard, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-ctx.Done()
		select {
		case <-time.After(*grace):
			log.Warn("shutting down: the grace period is over, abandoning what is in flight")
			cancel()
		case <-hard.Done():
		}
	}()
	log.Info("running", "source", cmp.Or(sourceID, "unknown"), "self_update", *selfUpdate, "cloud", base, "kinds", cfg.Kinds, "data", c.dataDir, "window_days", *windowDays, "dup_sim", *dupSim, "cluster_k", *clusterK, "cluster_minsim", *clusterMinSim, "merge_threshold", *mergeAt)
	return r.Run(ctx, hard)
}

// kindsWithTools drops the kinds whose tools are not installed, saying so once, so that the runner never claims
// work it cannot do and still does everything else. Today that is video and locate, which need ffmpeg and ffprobe.
func kindsWithTools(kinds []string, available func() error, log *slog.Logger) []string {
	needs := func(k string) bool { return k == "video" || k == "locate" }
	if !slices.ContainsFunc(kinds, needs) {
		return kinds
	}
	if err := available(); err != nil {
		log.Warn("not doing video work (posters, hover previews, lengths and locations of videos); everything else goes on", "err", err)
		return slices.DeleteFunc(slices.Clone(kinds), needs)
	}
	return kinds
}

// configDir is $XDG_CONFIG_HOME, or ~/.config.
func configDir() string {
	if dir := os.Getenv("XDG_CONFIG_HOME"); dir != "" {
		return dir
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config")
}

// loadEnvFile fills in the environment from ~/.config/photos/env (KEY=value lines) for variables
// that are not set already. The service's run.sh sources the same file.
func loadEnvFile() {
	f, err := os.Open(filepath.Join(configDir(), "photos", "env"))
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		k, v, ok := strings.Cut(line, "=")
		k = strings.TrimSpace(strings.TrimPrefix(k, "export "))
		if !ok || k == "" || strings.HasPrefix(k, "#") {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		if _, set := os.LookupEnv(k); !set {
			os.Setenv(k, v)
		}
	}
}
