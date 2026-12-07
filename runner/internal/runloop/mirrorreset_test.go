package runloop

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/mirror"
)

// A watermark the Worker no longer accepts will never fix itself by waiting: the cache is thrown away and every
// face pulled again, instead of the runner retrying the same bad watermark for good.
func TestARefusedWatermarkRebuildsTheCacheFromEmpty(t *testing.T) {
	fw := newFake(t)
	fw.addFace(1, 0, "", vec(0, 0))
	fw.addFace(2, 0, "", vec(1, 0))
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), g.r.det.Model())
	ctx := context.Background()
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatal(err)
	}
	fw.mutate(func() { fw.rejectSince = true })
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatalf("the cache was not rebuilt: %v", err)
	}
	if g.r.mir.Len() != 2 || g.r.mirrorReset {
		t.Fatalf("%d faces held, mirrorReset %v", g.r.mir.Len(), g.r.mirrorReset)
	}
}

// A Worker that refuses even a pull from empty gets one rebuild, not one per attempt.
func TestAMirrorThatKeepsFailingIsRebuiltOnlyOnce(t *testing.T) {
	fw := newFake(t)
	fw.addFace(1, 0, "", vec(0, 0))
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), g.r.det.Model())
	ctx := context.Background()
	fw.mutate(func() { fw.failPull = true })
	if err := g.r.syncMirror(ctx); err == nil {
		t.Fatal("a failing Worker was not reported")
	}
	if n := len(fw.callsOf("PullFaces")); n != 2 {
		t.Fatalf("%d pulls on the first failure, want the pull and its one rebuild", n)
	}
	if err := g.r.syncMirror(ctx); err == nil {
		t.Fatal("a failing Worker was not reported")
	}
	if n := len(fw.callsOf("PullFaces")); n != 3 {
		t.Fatalf("%d pulls after the second failure, want no second rebuild", n)
	}
}

// Faces a batch stored and a restart then forgot are still waiting for their person: each process clusters once.
func TestUnassignedFacesAtStartAreOwedOneClusteringPass(t *testing.T) {
	fw := newFake(t)
	for i := 0; i < 6; i++ {
		fw.addFace(int64(i+1), 0, "", vec(0, i))
	}
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}, ClusterAfter: 1000})
	g.start()
	defer g.stop()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		for _, f := range fw.liveFaces() {
			if f.person >= 1000 {
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the unassigned faces were never clustered")
}
