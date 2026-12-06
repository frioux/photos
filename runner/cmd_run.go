package main

import (
	"bufio"
	"context"
	"fmt"
	"image"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/runloop"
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

// checkClaimFlags refuses what the Worker's Claim refuses (1 to 100 items, a lease of 60 to 3600 s),
// which the runner would otherwise retry forever.
func checkClaimFlags(batch, lease int) error {
	if batch < 1 || batch > 100 {
		return fmt.Errorf("-batch %d: the Worker claims 1 to 100 items at once", batch)
	}
	if lease < 60 || lease > 3600 {
		return fmt.Errorf("-lease %d: the Worker leases for 60 to 3600 seconds", lease)
	}
	return nil
}

func cmdRun(ctx context.Context, args []string) error {
	var c common
	fs := newFlags("run", &c)
	cloudURL := fs.String("cloud", "", "the Worker's base URL ($PHOTOS_CLOUD)")
	kinds := fs.String("kinds", "render,faces,reassign", "kinds of work to do")
	faceModel := fs.String("faces", "buffalo_l", "face model set ("+strings.Join(faces.Names(), ", ")+")")
	batch := fs.Int("batch", 8, "items claimed at once")
	lease := fs.Int("lease", 900, "seconds a claimed batch is leased for (60 to 3600); it must cover the batch")
	workers := fs.Int("workers", 3, "items in flight at once (detection itself is one at a time)")
	stopAfter := fs.Int("stop-after", 0, "stop once this many items have been claimed and settled (0: never)")
	clusterAfter := fs.Int("cluster-after", 100, "new unassigned faces that start a clustering pass when idle")
	similarityAfter := fs.Int("similarity-after", 500, "new faces that make comparing people worthwhile in the middle of a long backfill (a big library waits for a tenth of its size)")
	mergeAt := fs.Float64("merge-threshold", float64(runloop.DefaultMergeThreshold), "similarity score (0..1) at which two people are proposed for an automatic merge; above 1 never merges")
	yield := fs.Bool("yield-to-games", false, "claim nothing and give back what is held while a Steam game runs (Linux), like podpipes")
	keepAwake := fs.Bool("keep-awake", true, "hold a systemd sleep inhibitor (systemd-inhibit) while working and a minute after; does nothing where there is none")
	reindex := fs.Bool("reindex-faces", false, "ask the Worker to redo the faces made by any other model (RequeueFaces), once, at start")
	maxMB := fs.Int("max-original-mb", 256, "largest original to download, in MiB")
	grace := fs.Duration("grace", time.Minute, "after SIGINT or SIGTERM, how long items in flight may finish")
	verbose := fs.Bool("v", false, "debug logging")
	if _, err := parse(fs, args); err != nil {
		return err
	}
	if err := checkClaimFlags(*batch, *lease); err != nil {
		return err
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
		Kinds: splitList(*kinds), Batch: *batch, LeaseSeconds: *lease, Workers: *workers, DataDir: c.dataDir,
		StopAfter: *stopAfter, ClusterAfter: *clusterAfter, ReindexFaces: *reindex,
		SimilarityAfter: *similarityAfter, MergeThreshold: float32(*mergeAt), YieldToGames: *yield,
		MaxOriginal: int64(*maxMB) << 20, Log: log,
	}
	if *keepAwake {
		if cfg.Inhibit = runloop.SystemdInhibit(); cfg.Inhibit == nil {
			log.Info("no systemd-inhibit on the PATH: the machine is not kept from sleeping while the runner works")
		}
	}
	var det runloop.Detector
	for _, k := range cfg.Kinds {
		if k == "faces" || k == "reassign" {
			if err := c.initORT(); err != nil {
				return err
			}
			eng, err := faces.Load(c.store(), *faceModel, faces.Options{})
			if err != nil {
				return err
			}
			log.Info("face model loaded", "model", eng.Model, "recognition", eng.Provider, "detection", eng.DetProv)
			d := &detector{model: eng.Model + "@" + eng.Version, e: eng}
			d.load = func() (*faces.Engine, error) {
				log.Info("loading the face model again")
				return faces.Load(c.store(), *faceModel, faces.Options{})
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
	log.Info("running", "cloud", base, "kinds", cfg.Kinds, "data", c.dataDir)
	return r.Run(ctx, hard)
}

// loadEnvFile fills in the environment from ~/.config/photos/env (KEY=value lines) for variables
// that are not set already. The service's run.sh sources the same file.
func loadEnvFile() {
	dir := os.Getenv("XDG_CONFIG_HOME")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return
		}
		dir = filepath.Join(home, ".config")
	}
	f, err := os.Open(filepath.Join(dir, "photos", "env"))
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
