package runloop

import (
	"context"
	"image"
	"log/slog"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/faces"
)

// fakeDet is a face model that finds `per` faces in every photo.
type fakeDet struct {
	model string
	per   int
	// dir gives the axis of the n-th face made (0-based), so a test says whom it looks like.
	dir func(n int) int
	// vecs, when set, gives the embedding of the n-th face made instead of one along an axis.
	vecs func(n int) []float32

	mu      sync.Mutex
	made    int
	delay   time.Duration // each Detect takes this long
	boom    bool          // Detect panics
	gate    chan struct{} // when set, Detect waits for it to be closed
	entered chan struct{} // gets a value when Detect starts
}

func (d *fakeDet) Model() string {
	if d.model == "" {
		return "buffalo_l@test"
	}
	return d.model
}

func (d *fakeDet) Detect(*image.RGBA) ([]faces.Face, faces.Timings, error) {
	if d.entered != nil {
		d.entered <- struct{}{}
	}
	if d.gate != nil {
		<-d.gate
	}
	if d.boom {
		panic("corrupt")
	}
	time.Sleep(d.delay)
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []faces.Face
	for i := 0; i < d.per; i++ {
		n := d.made
		d.made++
		dir := 0
		if d.dir != nil {
			dir = d.dir(n)
		}
		emb := vec(dir, n)
		if d.vecs != nil {
			emb = d.vecs(n)
		}
		out = append(out, faces.Face{Box: [4]float32{0.1, 0.1 + 0.1*float32(i), 0.3, 0.4 + 0.1*float32(i)}, Score: 0.9, Embedding: emb, Crop: testJPEG(24, 24)})
	}
	return out, faces.Timings{}, nil
}

type testWriter struct{ t *testing.T }

func (w testWriter) Write(p []byte) (int, error) { w.t.Log(string(p)); return len(p), nil }

// rig is a Runner wired to a fake Worker.
type rig struct {
	t      *testing.T
	fw     *fakeWorker
	r      *Runner
	soft   context.Context
	cancel context.CancelFunc
	done   chan error
}

func newRig(t *testing.T, fw *fakeWorker, det Detector, cfg Config) *rig {
	t.Helper()
	log := slog.New(slog.NewTextHandler(testWriter{t}, &slog.HandlerOptions{Level: slog.LevelDebug}))
	c, err := cloud.New(fw.srv.URL, fakeToken, cloud.Options{CallTimeout: 5 * time.Second, PingEvery: 30 * time.Millisecond, Silence: 3 * time.Second,
		MinBackoff: 10 * time.Millisecond, MaxBackoff: 40 * time.Millisecond}, log)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DataDir == "" {
		cfg.DataDir = filepath.Join(t.TempDir(), "data")
	}
	cfg.Log = log
	if cfg.MinWait == 0 {
		cfg.MinWait = 10 * time.Millisecond
	}
	r, err := New(cfg, c, det)
	if err != nil {
		t.Fatal(err)
	}
	return &rig{t: t, fw: fw, r: r}
}

// start runs the loop in the background; stop ends it as SIGTERM would.
func (g *rig) start() {
	g.soft, g.cancel = context.WithCancel(context.Background())
	g.done = make(chan error, 1)
	go func() { g.done <- g.r.Run(g.soft, context.Background()) }()
	g.t.Cleanup(func() { g.cancel() })
}

func (g *rig) stop() error {
	g.t.Helper()
	g.cancel()
	select {
	case err := <-g.done:
		return err
	case <-time.After(10 * time.Second):
		g.t.Fatal("the runner did not stop")
		return nil
	}
}

// run runs to completion (StopAfter must be set).
func (g *rig) run() error {
	g.t.Helper()
	g.start()
	select {
	case err := <-g.done:
		return err
	case <-time.After(20 * time.Second):
		g.t.Fatal("the runner did not stop by itself")
		return nil
	}
}
