package caption

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

// minder runs the server and ends it when the process that started it is
// gone, so a crash here does not leave gigabytes of model running for nobody.
const minder = `parent=$1; shift
"$@" &
child=$!
trap 'kill $child 2>/dev/null' TERM INT
while kill -0 "$parent" 2>/dev/null && kill -0 "$child" 2>/dev/null; do sleep 2; done
kill $child 2>/dev/null
wait $child`

// Timeouts on the model server.
var (
	healthDeadline = 5 * time.Minute  // loading a model takes a while
	healthTimeout  = 5 * time.Second  // per health probe
	streamIdle     = 2 * time.Minute  // no byte for this long means wedged
	requestLimit   = 10 * time.Minute // whole request, however chatty
)

// proc is a running llama-server.
type proc struct {
	cmd  *exec.Cmd
	base string
	done chan struct{}
	tail *tailBuffer
}

func (p *proc) alive() bool {
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

// stop ends the server and everything it spawned: SIGTERM to the process
// group, SIGKILL if it lingers.
func (p *proc) stop() {
	if !p.alive() {
		return
	}
	syscall.Kill(-p.cmd.Process.Pid, syscall.SIGTERM)
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		<-p.done
	}
}

// tailBuffer keeps the last lines of server output for error reports.
type tailBuffer struct {
	mu    sync.Mutex
	lines []string
}

func (t *tailBuffer) add(s string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.lines = append(t.lines, s)
	if len(t.lines) > 15 {
		t.lines = t.lines[1:]
	}
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := ""
	for _, l := range t.lines {
		out += "  " + l + "\n"
	}
	return out
}

// Server supervises one llama-server child. It is started on first use and
// stopped after sitting idle; only one is ever running.
type Server struct {
	Exe     string // llama-server path; empty means look it up
	Model   string // GGUF path
	MMProj  string // multimodal projector GGUF path
	Dir     string // working directory for the child (default: temp dir)
	Idle    time.Duration
	Log     func(format string, args ...any)
	BaseURL string // set in tests to talk to a stand-in server instead

	mu      sync.Mutex
	p       *proc
	timer   *time.Timer
	gen     int // bumped by each use, so an idle timer armed before it does nothing
	stopped bool
}

func (s *Server) logf(f string, a ...any) {
	if s.Log != nil {
		s.Log(f, a...)
	}
}

// FindServer locates llama-server.
func FindServer(explicit string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	if p, err := exec.LookPath("llama-server"); err == nil {
		return p, nil
	}
	for _, d := range []string{"/opt/homebrew/bin", "/usr/local/bin"} {
		p := filepath.Join(d, "llama-server")
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
	}
	return "", errors.New("llama-server not found; on macOS: brew install llama.cpp (on Linux build llama.cpp with CUDA and pass -llama-server)")
}

// base returns the server's address, starting it if need be, and arms the
// idle timer for when the caller's request is done.
func (s *Server) base(ctx context.Context) (string, error) {
	if s.BaseURL != "" {
		return s.BaseURL, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return "", errors.New("caption server closed")
	}
	if s.timer != nil {
		s.timer.Stop()
	}
	// Stop does not help when the timer's callback already fired and waits for
	// the lock, so the callback also checks that no use has begun since.
	s.gen++
	if s.p != nil && s.p.alive() {
		return s.p.base, nil
	}
	exe, err := FindServer(s.Exe)
	if err != nil {
		return "", err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	args := []string{"-m", s.Model, "-c", "4096", "-np", "1", "--host", "127.0.0.1", "--port", fmt.Sprint(port)}
	if s.MMProj != "" {
		args = append(args, "--mmproj", s.MMProj)
	}
	s.logf("starting llama-server (%s)", filepath.Base(s.Model))
	p, err := s.start(ctx, exe, args, fmt.Sprintf("http://127.0.0.1:%d", port))
	if err != nil {
		return "", err
	}
	s.p = p
	return p.base, nil
}

func (s *Server) start(ctx context.Context, exe string, args []string, base string) (*proc, error) {
	dir := s.Dir
	if dir == "" {
		dir = os.TempDir()
	}
	sh := append([]string{"-c", minder, "minder", fmt.Sprint(os.Getpid()), exe}, args...)
	cmd := exec.Command("/bin/sh", sh...)
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start llama-server: %w", err)
	}
	p := &proc{cmd: cmd, base: base, done: make(chan struct{}), tail: &tailBuffer{}}
	go func() {
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			p.tail.add(sc.Text())
		}
		cmd.Wait()
		close(p.done)
	}()
	deadline := time.Now().Add(healthDeadline)
	for time.Now().Before(deadline) {
		if healthy(ctx, base) {
			s.logf("llama-server ready")
			return p, nil
		}
		select {
		case <-p.done:
			return nil, fmt.Errorf("llama-server exited while starting:\n%s", p.tail)
		case <-ctx.Done():
			p.stop()
			return nil, ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
	p.stop()
	return nil, fmt.Errorf("llama-server did not become ready:\n%s", p.tail)
}

func healthy(ctx context.Context, base string) bool {
	ctx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/health", nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body)
	return resp.StatusCode == http.StatusOK
}

// release arms the idle timer: the server stops if nothing uses it for Idle.
func (s *Server) release() {
	if s.BaseURL != "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	idle := s.Idle
	if idle == 0 {
		idle = 10 * time.Minute
	}
	if s.timer != nil {
		s.timer.Stop()
	}
	gen := s.gen
	s.timer = time.AfterFunc(idle, func() { s.idleStop(gen) })
}

// idleStop stops the child unless a use began after the timer for gen was
// armed: base bumps gen, so a callback that lost the race does nothing.
func (s *Server) idleStop(gen int) {
	s.mu.Lock()
	if s.gen != gen {
		s.mu.Unlock()
		return
	}
	p := s.p
	s.p = nil
	s.mu.Unlock()
	if p != nil {
		s.logf("llama-server idle; stopping")
		p.stop()
	}
}

// Running reports whether a child is up.
func (s *Server) Running() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.p != nil && s.p.alive()
}

// Close stops the server for good.
func (s *Server) Close() {
	s.mu.Lock()
	s.stopped = true
	if s.timer != nil {
		s.timer.Stop()
	}
	p := s.p
	s.p = nil
	s.mu.Unlock()
	if p != nil {
		p.stop()
	}
}
