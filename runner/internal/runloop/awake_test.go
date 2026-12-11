package runloop

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// inhibitors stands in for systemd-inhibit: each command is a sleep that notes its pid in a
// file, so that whether one is held is whether one of those processes is alive.
type inhibitors struct {
	pids string
	n    atomic.Int64
	args []string // the sleep of each command made, in turn; the last repeats
}

func newInhibitors(t *testing.T, args ...string) *inhibitors {
	return &inhibitors{pids: filepath.Join(t.TempDir(), "pids"), args: args}
}

func (h *inhibitors) make() *exec.Cmd {
	d := "30"
	if len(h.args) > 0 {
		d = h.args[min(int(h.n.Add(1))-1, len(h.args)-1)]
	}
	return exec.Command("sh", "-c", `echo $$ >> "$0"; exec sleep "$1"`, h.pids, d)
}

func (h *inhibitors) pidList() []int {
	b, _ := os.ReadFile(h.pids)
	var out []int
	for _, f := range strings.Fields(string(b)) {
		if p, err := strconv.Atoi(f); err == nil {
			out = append(out, p)
		}
	}
	return out
}

// started is how many commands got as far as running.
func (h *inhibitors) started() int { return len(h.pidList()) }

func (h *inhibitors) alive() int {
	n := 0
	for _, p := range h.pidList() {
		if syscall.Kill(p, 0) == nil {
			n++
		}
	}
	return n
}

func startAwake(t *testing.T, h *inhibitors, linger time.Duration) (a *awake, stop func()) {
	t.Helper()
	a = newAwake(h.make, linger, 20*time.Millisecond, slog.New(slog.NewTextHandler(testWriter{t}, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.run(ctx); close(done) }()
	stop = func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("the inhibitor did not stop")
		}
	}
	t.Cleanup(stop)
	return a, stop
}

func TestAwakeHeldWhileBusyAndReleasedAfterTheLinger(t *testing.T) {
	h := newInhibitors(t)
	a, _ := startAwake(t, h, 150*time.Millisecond)
	if h.started() != 0 {
		t.Fatal("held before any work")
	}
	a.set(true)
	eventually(t, "the inhibitor", func() bool { return h.alive() == 1 })
	a.set(false)
	time.Sleep(50 * time.Millisecond)
	if h.alive() != 1 {
		t.Fatal("released before the linger was over")
	}
	// Busy again within the linger: the same one is kept, and the linger starts over.
	a.set(true)
	time.Sleep(250 * time.Millisecond)
	if h.alive() != 1 || h.started() != 1 {
		t.Fatalf("alive %d, started %d: busy again should keep the one held", h.alive(), h.started())
	}
	a.set(false)
	eventually(t, "release after the linger", func() bool { return h.alive() == 0 })
	if h.started() != 1 {
		t.Fatalf("started %d", h.started())
	}
}

func TestAwakeStartedAgainIfItEndsWhileWanted(t *testing.T) {
	h := newInhibitors(t, "0.05", "30")
	a, _ := startAwake(t, h, time.Minute)
	a.set(true)
	eventually(t, "a second inhibitor", func() bool { return h.started() == 2 && h.alive() == 1 })
}

func TestAwakeDoesNotRestartWhenNotWanted(t *testing.T) {
	h := newInhibitors(t, "0.2")
	a, _ := startAwake(t, h, time.Minute)
	a.set(true)
	eventually(t, "the inhibitor", func() bool { return h.started() == 1 })
	a.set(false)
	time.Sleep(500 * time.Millisecond) // it ends by itself, not wanted now
	if h.started() != 1 || h.alive() != 0 {
		t.Fatalf("started %d, alive %d", h.started(), h.alive())
	}
}

func TestAwakeKilledOnShutdownEvenWhenBusy(t *testing.T) {
	h := newInhibitors(t)
	a, stop := startAwake(t, h, time.Minute)
	a.set(true)
	eventually(t, "the inhibitor", func() bool { return h.alive() == 1 })
	stop()
	if h.alive() != 0 {
		t.Fatal("the inhibitor outlived the runner")
	}
}

func TestAwakeNothingToRunIsHarmless(t *testing.T) {
	a := newAwake(nil, time.Second, time.Second, slog.New(slog.NewTextHandler(testWriter{t}, nil)))
	a.set(true)
	a.run(context.Background()) // returns at once
}

func TestAwakeFollowsTheRunner(t *testing.T) {
	fw := newFake(t)
	fw.addFacesPhoto(1)
	proc := t.TempDir()
	h := newInhibitors(t)
	det := &fakeDet{per: 1}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, Workers: 1, Batch: 3, YieldToGames: true, GameProc: proc, GamePoll: 20 * time.Millisecond,
		Inhibit: h.make, AwakeLinger: 300 * time.Millisecond, AwakeRetry: 20 * time.Millisecond})
	g.start()
	eventually(t, "the work done", func() bool { return fw.photo(1).state["faces"] == "done" })
	eventually(t, "the inhibitor held while working", func() bool { return h.started() > 0 })
	eventually(t, "the machine let go after the linger", func() bool { return h.alive() == 0 })
	// A game starts: no work, no inhibitor, even when something wakes the runner.
	if err := os.MkdirAll(filepath.Join(proc, "4242"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(proc, "4242", "cmdline"), []byte("reaper\x00SteamLaunch\x00AppId=1\x00"), 0o644)
	eventually(t, "the game noticed", func() bool { return g.r.playing.Load() })
	started := h.started()
	fw.addFacesPhoto(2)
	fw.wake()
	time.Sleep(600 * time.Millisecond)
	if h.started() != started || h.alive() != 0 {
		t.Fatalf("held during a game: started %d (was %d), alive %d", h.started(), started, h.alive())
	}
	os.RemoveAll(filepath.Join(proc, "4242"))
	eventually(t, "work after the game", func() bool { return fw.photo(2).state["faces"] == "done" })
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
	if h.alive() != 0 {
		t.Fatal("the inhibitor outlived Run")
	}
}

// Asking for work is not working: wakes that turn out to be about nothing (the Worker's cron saying its source,
// a reconnect) must not hold the machine awake, or a machine that sleeps when idle never does.
func TestAwakeNotHeldByAnEmptyClaim(t *testing.T) {
	fw := newFake(t)
	h := newInhibitors(t)
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces", "reassign"}, Workers: 1, Batch: 3,
		Inhibit: h.make, AwakeLinger: 50 * time.Millisecond, AwakeRetry: 20 * time.Millisecond})
	g.start()
	eventually(t, "a first Claim", func() bool { return len(fw.callsOf("Claim")) > 0 })
	for range 3 {
		claims := len(fw.callsOf("Claim"))
		fw.wake()
		eventually(t, "a Claim after the wake", func() bool { return len(fw.callsOf("Claim")) > claims })
	}
	claims := len(fw.callsOf("Claim"))
	fw.dropSockets()
	eventually(t, "a Claim after the reconnect", func() bool { return len(fw.callsOf("Claim")) > claims })
	time.Sleep(100 * time.Millisecond)
	if h.started() != 0 {
		t.Fatalf("held %d times with nothing to do", h.started())
	}
	// And real work still holds it.
	fw.addFacesPhoto(1)
	fw.wake()
	eventually(t, "the work done", func() bool { return fw.photo(1).state["faces"] == "done" })
	eventually(t, "the inhibitor held for the work", func() bool { return h.started() == 1 })
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}
