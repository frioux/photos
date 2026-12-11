package runloop

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// Defaults of the sleep inhibitor, as in podpipes: a minute of idleness before the
// machine may sleep again, so that work one batch after another does not make it come and go.
const (
	defaultAwakeLinger = time.Minute
	defaultAwakeRetry  = 5 * time.Second
	// shortWait is how soon a next_at must be for the runner to stay awake until it: a
	// sleeping machine would lose it, since nothing wakes the machine but the Worker's
	// wake-on-LAN, which comes only when there is work the Worker knows of.
	shortWait = 5 * time.Minute
)

// SystemdInhibit returns a function that makes the command holding a systemd sleep
// inhibitor, or nil when systemd-inhibit is not on the PATH (macOS, a Linux without systemd).
// The command ends by itself when this process does, so that a crash (even a SIGKILL)
// does not keep the machine awake for good.
func SystemdInhibit() func() *exec.Cmd {
	exe, err := exec.LookPath("systemd-inhibit")
	if err != nil {
		return nil
	}
	return func() *exec.Cmd {
		return exec.Command(exe, "--what=sleep", "--who=photos-runner", "--why=working through the photo queue",
			"/bin/sh", "-c", `while kill -0 "$0" 2>/dev/null; do sleep 5; done`, strconv.Itoa(os.Getpid()))
	}
}

// awake holds the sleep inhibitor (a child process) while the runner is busy and for
// linger after it was last busy. It does nothing when it has no command to run.
type awake struct {
	cmd    func() *exec.Cmd // nil: never holds anything
	linger time.Duration
	retry  time.Duration // before starting again a command that ended or would not start
	log    *slog.Logger

	mu   sync.Mutex
	busy bool
	poke chan struct{}
}

func newAwake(cmd func() *exec.Cmd, linger, retry time.Duration, log *slog.Logger) *awake {
	return &awake{cmd: cmd, linger: linger, retry: retry, log: log, poke: make(chan struct{}, 1)}
}

// set says whether the runner is working: true while it holds items, runs a library-wide pass, updates
// itself or waits out a short next_at; false when it waits for a wake or has nothing it may do (a game).
// Asking the Worker for work is not working: an empty Claim never holds the machine awake.
func (a *awake) set(busy bool) {
	a.mu.Lock()
	changed := a.busy != busy
	a.busy = busy
	a.mu.Unlock()
	if changed {
		select {
		case a.poke <- struct{}{}:
		default:
		}
	}
}

func (a *awake) isBusy() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.busy
}

// run keeps the inhibitor as set wants it until ctx ends, and then lets go of it.
func (a *awake) run(ctx context.Context) {
	if a.cmd == nil {
		return
	}
	var (
		cmd     *exec.Cmd
		exited  chan struct{}
		lingerT *time.Timer
		lingerC <-chan time.Time
		retryT  *time.Timer
		retryC  <-chan time.Time
		failing bool // the last start failed, or the command ended early: logged once
	)
	release := func() {
		if cmd == nil {
			return
		}
		syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		select {
		case <-exited:
		case <-time.After(5 * time.Second):
			syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-exited
		}
		cmd, exited = nil, nil
		a.log.Info("the machine may sleep again")
	}
	defer release()
	stop := func(t **time.Timer, c *<-chan time.Time) {
		if *t != nil {
			(*t).Stop()
			*t, *c = nil, nil
		}
	}
	defer stop(&lingerT, &lingerC)
	defer stop(&retryT, &retryC)
	for {
		switch busy := a.isBusy(); {
		case busy:
			stop(&lingerT, &lingerC)
			if cmd == nil && retryT == nil {
				c := a.cmd()
				c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
				if err := c.Start(); err != nil {
					if !failing {
						a.log.Warn("could not hold off the machine's sleep", "err", err)
					}
					failing = true
					retryT = time.NewTimer(a.retry)
					retryC = retryT.C
					break
				}
				failing = false
				cmd, exited = c, make(chan struct{})
				go func(c *exec.Cmd, done chan struct{}) { c.Wait(); close(done) }(c, exited)
				a.log.Info("holding off the machine's sleep while there is work")
			}
		default:
			stop(&retryT, &retryC)
			if cmd != nil && lingerT == nil {
				lingerT = time.NewTimer(a.linger)
				lingerC = lingerT.C
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-a.poke:
		case <-retryC:
			retryT, retryC = nil, nil
		case <-lingerC:
			lingerT, lingerC = nil, nil
			if !a.isBusy() {
				release()
			}
		case <-exited:
			cmd, exited = nil, nil
			if a.isBusy() {
				if !failing {
					a.log.Warn("the sleep inhibitor ended early; starting it again")
				}
				failing = true
				retryT = time.NewTimer(a.retry)
				retryC = retryT.C
			}
		}
	}
}
