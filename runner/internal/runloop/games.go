package runloop

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Unloader is implemented by a Detector or Embedder that can let go of its models (and so of
// GPU memory) and load them again when it is next used.
type Unloader interface{ Unload() }

// defaultGamePoll is how often /proc is looked at: a game is no quicker to start than that.
const defaultGamePoll = 3 * time.Second

// gameRunning reports whether Steam has a game running, the way podpipes does: Steam
// starts every game under a reaper process whose command line says
// "SteamLaunch AppId=<n>" (arguments are separated by NULs). root is where /proc is.
func gameRunning(root string) bool {
	dirs, _ := filepath.Glob(filepath.Join(root, "[0-9]*", "cmdline"))
	for _, f := range dirs {
		b, err := os.ReadFile(f)
		if err != nil {
			continue // the process ended since it was listed
		}
		if strings.Contains(strings.ReplaceAll(string(b), "\x00", " "), "SteamLaunch AppId=") {
			return true
		}
	}
	return false
}

// games is the state of -yield-to-games: whether a game is running, and the heavy
// work (a batch, a library-wide pass) that is to be stopped when one starts.
type games struct {
	mu      sync.Mutex
	cancels map[int]context.CancelCauseFunc
	next    int
}

// heavyCtx returns a context that ends with errGame when a game starts (at once, if
// one is running), and the function that releases it.
func (r *Runner) heavyCtx(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancelCause(parent)
	r.games.mu.Lock()
	if r.games.cancels == nil {
		r.games.cancels = map[int]context.CancelCauseFunc{}
	}
	id := r.games.next
	r.games.next++
	r.games.cancels[id] = cancel
	r.games.mu.Unlock()
	if r.playing.Load() {
		cancel(errGame)
	}
	return ctx, func() {
		r.games.mu.Lock()
		delete(r.games.cancels, id)
		r.games.mu.Unlock()
		cancel(nil)
	}
}

// SetPlaying says whether a game is running: what watchGames finds out from /proc, for
// anything that knows better (a test).
func (r *Runner) SetPlaying(playing bool) {
	if r.playing.Swap(playing) == playing {
		return
	}
	if !playing {
		r.log.Info("the game ended; work resumes")
		select {
		case r.resume <- struct{}{}:
		default:
		}
		return
	}
	r.log.Info("a game started; giving back what is held and claiming nothing until it ends")
	r.games.mu.Lock()
	for _, cancel := range r.games.cancels {
		cancel(errGame)
	}
	r.games.mu.Unlock()
	select { // wakes a loop that is sleeping so that it notices
	case r.resume <- struct{}{}:
	default:
	}
}

// watchGames follows /proc until ctx ends. Without Steam's reaper on the machine, and on
// systems with no /proc (macOS), nothing is ever found.
func (r *Runner) watchGames(ctx context.Context) {
	root, poll := r.cfg.GameProc, r.cfg.GamePoll
	if poll == 0 {
		poll = defaultGamePoll
	}
	r.SetPlaying(gameRunning(root))
	t := time.NewTicker(poll)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.SetPlaying(gameRunning(root))
		}
	}
}

// startGames starts the watcher if -yield-to-games is on and this system can tell.
func (r *Runner) startGames(ctx context.Context) {
	if !r.cfg.YieldToGames {
		return
	}
	if r.cfg.GameProc == "" {
		if runtime.GOOS != "linux" {
			r.log.Warn("-yield-to-games does nothing on " + runtime.GOOS + ": a running game is recognised by Steam's reaper process in /proc, which this system has not; the runner will not yield")
			return
		}
		r.cfg.GameProc = "/proc"
	}
	r.log.Info("yielding to games: no claims and nothing held while a Steam game runs", "proc", r.cfg.GameProc)
	go r.watchGames(ctx)
}

// pauseForGame is what the loop does while a game is running: it unloads the models and
// waits until the game ends (or the runner is told to stop), claiming nothing. It
// reports whether it paused.
func (r *Runner) pauseForGame(soft context.Context) bool {
	if !r.playing.Load() {
		return false
	}
	for _, model := range []any{r.det, r.cfg.Embedder} {
		if u, ok := model.(Unloader); ok {
			u.Unload()
		}
	}
	r.awake.set(false)
	r.setPhase(soft, "waiting for a game to finish")
	for r.playing.Load() {
		select {
		case <-soft.Done():
			return true
		case <-r.resume:
		}
	}
	r.setPhase(soft, "idle")
	return true
}
