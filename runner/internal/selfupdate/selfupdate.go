// Package selfupdate replaces the running runner with one built from the source the Worker carries (cloud/RUNNER.md,
// "Updating itself"). The source arrives as a .tar.gz whose SHA-256 is its id; it is unpacked beside the install,
// set up, built and smoke-tested there, and only then swapped in. Any failure leaves the old binary and source alone.
package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	// MaxDownload caps the tarball (the source is about 150 KiB).
	MaxDownload = 32 << 20
	maxUnpacked = 128 << 20
	maxFiles    = 5000
	// downloadTries is how often the source is asked for, waiting firstWait and then twice as long each time: about
	// two minutes in all.
	downloadTries = 7
)

// firstWait is the wait after the first failed download (a variable so that tests can shorten it).
var firstWait = 2 * time.Second

// Wanted says whether to update: the binary knows its own source (a dev build has none and never updates), the Worker
// wants another, and that one has not already failed in this process.
func Wanted(own, wanted, failed string) bool {
	return own != "" && wanted != "" && wanted != own && wanted != failed
}

// Updater does one update. Fetch downloads the tarball (at most limit bytes); Run runs a command in dir with env added
// to the environment and returns its error with the tail of its output. Both default to the real ones where nil.
type Updater struct {
	Root    string // the install: ~/photos-runner, the directory of the running executable
	UnitDir string // where the systemd user unit goes (~/.config/systemd/user); empty: not installed
	Fetch   func(ctx context.Context, limit int64) ([]byte, error)
	Run     func(ctx context.Context, dir string, env []string, name string, args ...string) error
	Log     *slog.Logger
}

// stamp is the variable the build sets to the source id: -ldflags "-X main.sourceID=<id>".
const stamp = "main.sourceID"

// Update installs the source with this id. It returns nil only after the new binary and source are in place: the
// caller then exits and systemd starts the new one.
func (u *Updater) Update(ctx context.Context, id string) (err error) {
	newSrc, newBin := filepath.Join(u.Root, "src.new"), filepath.Join(u.Root, "runner.new")
	clean := func() {
		os.RemoveAll(newSrc)
		os.Remove(newBin)
	}
	clean()
	defer func() {
		if err != nil {
			clean()
		}
	}()

	data, err := u.download(ctx, id)
	if err != nil {
		return err
	}
	if err := Extract(data, newSrc); err != nil {
		return fmt.Errorf("unpack: %w", err)
	}

	run := u.Run
	if run == nil {
		run = runCommand
	}
	step := func(timeout time.Duration, what, dir string, env []string, name string, args ...string) error {
		u.Log.Info("updating the runner", "step", what)
		c, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		if err := run(c, dir, env, name, args...); err != nil {
			return fmt.Errorf("%s: %w", what, err)
		}
		return nil
	}
	// The same environment service/deploy-linux.sh builds with.
	env := []string{
		"PATH=" + filepath.Join(u.Root, "go", "bin") + string(os.PathListSeparator) + os.Getenv("PATH"),
		"GOPATH=" + filepath.Join(u.Root, "gopath"), "GOCACHE=" + filepath.Join(u.Root, "gocache"),
		"GOTOOLCHAIN=local", "CGO_ENABLED=1",
	}
	// The toolchain and libraries are downloaded the first time (gigabytes), and checked every time.
	if err := step(time.Hour, "linux-setup.sh", newSrc, nil, "sh", filepath.Join(newSrc, "service", "linux-setup.sh")); err != nil {
		return err
	}
	goBin := filepath.Join(u.Root, "go", "bin", "go")
	if err := step(30*time.Minute, "go build", newSrc, env, goBin, "build", "-ldflags", "-X "+stamp+"="+id, "-o", newBin, "."); err != nil {
		return err
	}
	if err := step(2*time.Minute, "smoke test", newSrc, nil, newBin, "models"); err != nil {
		return err
	}

	if err := swap(u.Root); err != nil {
		return err
	}
	// The binary is in place: a unit that cannot be installed is worth saying but does not undo the update.
	if err := u.installUnit(step); err != nil {
		u.Log.Warn("the new runner is installed, but its systemd unit is not", "err", err)
	}
	return nil
}

// download fetches the source with this id. Just after a deploy the new id can arrive while the Worker that answers the
// download is still the old one, with the old source, so a wrong source is asked for again, as a failed download is.
func (u *Updater) download(ctx context.Context, id string) ([]byte, error) {
	wait := firstWait
	for try := 1; ; try++ {
		data, err := u.fetch(ctx, id)
		if err == nil {
			return data, nil
		}
		if try == downloadTries || ctx.Err() != nil {
			return nil, err
		}
		u.Log.Warn("the runner's source could not be had; trying again", "err", err, "try", try, "wait", wait)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait):
		}
		wait *= 2
	}
}

func (u *Updater) fetch(ctx context.Context, id string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	data, err := u.Fetch(ctx, MaxDownload)
	if err != nil {
		return nil, fmt.Errorf("download: %w", err)
	}
	return data, verify(data, id)
}

// swap puts src.new and runner.new in place of src and runner. The binary is replaced by one rename, so it is never
// half written; the source directory takes two, and goes back if the binary cannot follow.
func swap(root string) error {
	src, newSrc, oldSrc := filepath.Join(root, "src"), filepath.Join(root, "src.new"), filepath.Join(root, "src.old")
	if err := os.RemoveAll(oldSrc); err != nil {
		return err
	}
	hadSrc := true
	if err := os.Rename(src, oldSrc); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		hadSrc = false
	}
	if err := os.Rename(newSrc, src); err != nil {
		if hadSrc {
			os.Rename(oldSrc, src)
		}
		return err
	}
	if err := os.Rename(filepath.Join(root, "runner.new"), filepath.Join(root, "runner")); err != nil {
		os.RemoveAll(newSrc) // the install is as before
		os.Rename(src, newSrc)
		if hadSrc {
			os.Rename(oldSrc, src)
		}
		return err
	}
	os.RemoveAll(oldSrc)
	return nil
}

// installUnit copies the new source's unit file to the user's systemd directory if it differs, and reloads systemd.
func (u *Updater) installUnit(step func(time.Duration, string, string, []string, string, ...string) error) error {
	if u.UnitDir == "" {
		return nil
	}
	want, err := os.ReadFile(filepath.Join(u.Root, "src", "service", "photos-runner.service"))
	if err != nil {
		return err
	}
	dest := filepath.Join(u.UnitDir, "photos-runner.service")
	if have, err := os.ReadFile(dest); err == nil && bytes.Equal(have, want) {
		return nil
	}
	if err := os.MkdirAll(u.UnitDir, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(dest+".new", want, 0o644); err != nil {
		return err
	}
	if err := os.Rename(dest+".new", dest); err != nil {
		return err
	}
	return step(time.Minute, "systemctl daemon-reload", u.Root, nil, "systemctl", "--user", "daemon-reload")
}

func verify(data []byte, id string) error {
	sum := sha256.Sum256(data)
	if got := hex.EncodeToString(sum[:]); got != id {
		return fmt.Errorf("the source downloaded is %s, not the wanted %s", got[:12], shortID(id))
	}
	return nil
}

func shortID(id string) string { return id[:min(len(id), 12)] }

// Extract unpacks a .tar.gz of regular files into dir (which must not exist). It refuses everything else: absolute
// paths, "..", links, devices, a file twice, and more than the limits allow.
func Extract(data []byte, dir string) error {
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer zr.Close()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tr := tar.NewReader(io.LimitReader(zr, maxUnpacked+1))
	var total int64
	files := 0
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if !fs.ValidPath(h.Name) || h.Name == "." || strings.Contains(h.Name, `\`) {
			return fmt.Errorf("refusing the path %q", h.Name)
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(filepath.Join(dir, h.Name), 0o755); err != nil {
				return err
			}
			continue
		case tar.TypeReg:
		default:
			return fmt.Errorf("refusing %q: not a plain file (type %q)", h.Name, h.Typeflag)
		}
		if files++; files > maxFiles {
			return errors.New("too many files")
		}
		if total += h.Size; h.Size < 0 || total > maxUnpacked {
			return errors.New("the source unpacks to more than the limit")
		}
		dest := filepath.Join(dir, h.Name)
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if h.Mode&0o111 != 0 {
			mode = 0o755
		}
		f, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if err != nil {
			return err
		}
		n, err := io.Copy(f, tr)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
		if n != h.Size {
			return fmt.Errorf("%q is shorter than its header says", h.Name)
		}
	}
	return nil
}

// runCommand runs a command, and on failure says how and quotes the end of what it printed.
func runCommand(ctx context.Context, dir string, env []string, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	var out tail
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = 10 * time.Second
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		if s := strings.TrimSpace(out.String()); s != "" {
			return fmt.Errorf("%w: %s", err, s)
		}
		return err
	}
	return nil
}

// tail keeps the last 250 bytes written to it.
type tail struct{ b []byte }

func (t *tail) Write(p []byte) (int, error) {
	t.b = append(t.b, p...)
	if len(t.b) > 250 {
		t.b = t.b[len(t.b)-250:]
	}
	return len(p), nil
}

func (t *tail) String() string { return string(t.b) }
