package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	firstWait = time.Millisecond
	os.Exit(m.Run())
}

type entry struct {
	name, body string
	typ        byte
	mode       int64
	link       string
}

func makeTar(t *testing.T, entries ...entry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	for _, e := range entries {
		typ := e.typ
		if typ == 0 {
			typ = tar.TypeReg
		}
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		if err := tw.WriteHeader(&tar.Header{Name: e.name, Typeflag: typ, Mode: mode, Size: int64(len(e.body)), Linkname: e.link}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(e.body)); err != nil {
			t.Fatal(err)
		}
	}
	tw.Close()
	zw.Close()
	return buf.Bytes()
}

func idOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestWanted(t *testing.T) {
	for _, c := range []struct {
		own, wanted, failed string
		want                bool
	}{
		{"a", "b", "", true},
		{"a", "a", "", false},  // up to date
		{"", "b", "", false},   // a dev build never updates
		{"a", "", "", false},   // the Worker names none (an older one)
		{"a", "b", "b", false}, // it failed here already
		{"a", "c", "b", true},  // a newer deploy tries again
	} {
		if got := Wanted(c.own, c.wanted, c.failed); got != c.want {
			t.Errorf("Wanted(%q, %q, %q) = %v", c.own, c.wanted, c.failed, got)
		}
	}
}

func TestExtract(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "out")
	data := makeTar(t,
		entry{name: "go.mod", body: "module x\n"},
		entry{name: "service/linux-setup.sh", body: "#!/bin/sh\n", mode: 0o755},
		entry{name: "internal/a/a.go", body: "package a\n"},
	)
	if err := Extract(data, dir); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "internal/a/a.go")); string(b) != "package a\n" {
		t.Errorf("a.go = %q", b)
	}
	if st, _ := os.Stat(filepath.Join(dir, "service/linux-setup.sh")); st == nil || st.Mode()&0o111 == 0 {
		t.Error("the script lost its execute bit")
	}
}

func TestExtractRefuses(t *testing.T) {
	for name, e := range map[string]entry{
		"parent":        {name: "../evil", body: "x"},
		"nested parent": {name: "a/../../evil", body: "x"},
		"absolute":      {name: "/etc/passwd", body: "x"},
		"backslash":     {name: `a\..\b`, body: "x"},
		"symlink":       {name: "l", typ: tar.TypeSymlink, link: "/etc"},
		"hardlink":      {name: "h", typ: tar.TypeLink, link: "go.mod"},
		"device":        {name: "d", typ: tar.TypeChar},
		"fifo":          {name: "f", typ: tar.TypeFifo},
	} {
		dir := filepath.Join(t.TempDir(), "out")
		if err := Extract(makeTar(t, entry{name: "ok", body: "1"}, e), dir); err == nil {
			t.Errorf("%s: extracted", name)
		}
		if _, err := os.Lstat(filepath.Join(filepath.Dir(dir), "evil")); err == nil {
			t.Errorf("%s: wrote outside", name)
		}
	}
	dir := filepath.Join(t.TempDir(), "out")
	if err := Extract(makeTar(t, entry{name: "a", body: "1"}, entry{name: "a", body: "2"}), dir); err == nil {
		t.Error("a file twice was accepted")
	}
	if err := Extract([]byte("not a gzip"), filepath.Join(t.TempDir(), "o")); err == nil {
		t.Error("garbage was accepted")
	}
}

func TestExtractSizeCap(t *testing.T) {
	// A few KiB of gzip that would unpack to more than the limit.
	chunk := strings.Repeat("0", 1<<20)
	var entries []entry
	for i := 0; i < maxUnpacked>>20+2; i++ {
		entries = append(entries, entry{name: "f" + string(rune('a'+i%26)) + string(rune('a'+i/26)), body: chunk})
	}
	data := makeTar(t, entries...)
	if len(data) > 1<<20 {
		t.Fatalf("test archive is %d bytes", len(data))
	}
	if err := Extract(data, filepath.Join(t.TempDir(), "out")); err == nil {
		t.Error("an archive over the size cap was unpacked")
	}
}

// install makes a root with an old binary and source, and a fake toolchain that builds (or fails to).
func install(t *testing.T) (root string, u *Updater, calls *[]string) {
	t.Helper()
	root = t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(root, "src", "service"), 0o755))
	must(os.WriteFile(filepath.Join(root, "src", "main.go"), []byte("old"), 0o644))
	must(os.WriteFile(filepath.Join(root, "runner"), []byte("old binary"), 0o755))
	calls = new([]string)
	u = &Updater{Root: root, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	u.Run = func(_ context.Context, dir string, env []string, name string, args ...string) error {
		*calls = append(*calls, filepath.Base(name)+" "+strings.Join(args, " "))
		if filepath.Base(name) == "go" {
			joined := strings.Join(env, " ")
			for _, want := range []string{"GOTOOLCHAIN=local", "CGO_ENABLED=1", "GOPATH=" + filepath.Join(root, "gopath"), "GOCACHE=" + filepath.Join(root, "gocache"), "PATH=" + filepath.Join(root, "go", "bin")} {
				if !strings.Contains(joined, want) {
					t.Errorf("the build lacks %s", want)
				}
			}
			return os.WriteFile(filepath.Join(root, "runner.new"), []byte("new binary"), 0o755)
		}
		return nil
	}
	return root, u, calls
}

func newSource(t *testing.T) []byte {
	return makeTar(t, entry{name: "main.go", body: "new"}, entry{name: "service/linux-setup.sh", body: "#!/bin/sh\n", mode: 0o755}, entry{name: "service/photos-runner.service", body: "[Unit]\n"})
}

func read(t *testing.T, path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func leftovers(t *testing.T, root string) {
	t.Helper()
	for _, n := range []string{"src.new", "src.old", "runner.new"} {
		if _, err := os.Lstat(filepath.Join(root, n)); err == nil {
			t.Errorf("%s was left behind", n)
		}
	}
}

func TestUpdateReplacesBinaryAndSource(t *testing.T) {
	root, u, calls := install(t)
	data := newSource(t)
	u.Fetch = func(context.Context, int64) ([]byte, error) { return data, nil }
	u.UnitDir = filepath.Join(t.TempDir(), "systemd", "user")
	if err := u.Update(context.Background(), idOf(data)); err != nil {
		t.Fatal(err)
	}
	if read(t, filepath.Join(root, "runner")) != "new binary" || read(t, filepath.Join(root, "src", "main.go")) != "new" {
		t.Error("the new files are not in place")
	}
	leftovers(t, root)
	if read(t, filepath.Join(u.UnitDir, "photos-runner.service")) != "[Unit]\n" {
		t.Error("the unit was not installed")
	}
	got := strings.Join(*calls, "\n")
	for _, want := range []string{"linux-setup.sh", "-X main.sourceID=" + idOf(data), "runner.new models", "systemctl --user daemon-reload"} {
		if !strings.Contains(got, want) {
			t.Errorf("no call with %q in\n%s", want, got)
		}
	}
	// The same unit again needs no reload.
	root2, u2, calls2 := install(t)
	u2.Fetch = u.Fetch
	u2.UnitDir = u.UnitDir
	if err := u2.Update(context.Background(), idOf(data)); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(*calls2, "\n"), "daemon-reload") {
		t.Error("an unchanged unit was reloaded")
	}
	_ = root2
}

func TestUpdateFailureLeavesTheOldInstall(t *testing.T) {
	data := newSource(t)
	for name, tc := range map[string]struct {
		fetch func(context.Context, int64) ([]byte, error)
		id    string
		fail  string // the command that fails
	}{
		"download":      {fetch: func(context.Context, int64) ([]byte, error) { return nil, errors.New("HTTP 500") }, id: idOf(data)},
		"hash mismatch": {fetch: func(context.Context, int64) ([]byte, error) { return data, nil }, id: strings.Repeat("0", 64)},
		"bad archive":   {fetch: func(context.Context, int64) ([]byte, error) { return []byte("x"), nil }, id: idOf([]byte("x"))},
		"setup":         {fetch: func(context.Context, int64) ([]byte, error) { return data, nil }, id: idOf(data), fail: "sh"},
		"build":         {fetch: func(context.Context, int64) ([]byte, error) { return data, nil }, id: idOf(data), fail: "go"},
		"smoke test":    {fetch: func(context.Context, int64) ([]byte, error) { return data, nil }, id: idOf(data), fail: "runner.new"},
	} {
		t.Run(name, func(t *testing.T) {
			root, u, _ := install(t)
			ok := u.Run
			u.Run = func(ctx context.Context, dir string, env []string, cmd string, args ...string) error {
				if err := ok(ctx, dir, env, cmd, args...); err != nil {
					return err
				}
				if tc.fail != "" && filepath.Base(cmd) == tc.fail {
					os.WriteFile(filepath.Join(root, "runner.new"), []byte("half"), 0o755)
					return errors.New("exit status 1: boom")
				}
				return nil
			}
			u.Fetch = tc.fetch
			if err := u.Update(context.Background(), tc.id); err == nil {
				t.Fatal("the update did not fail")
			}
			if read(t, filepath.Join(root, "runner")) != "old binary" || read(t, filepath.Join(root, "src", "main.go")) != "old" {
				t.Error("the old install was touched")
			}
			leftovers(t, root)
		})
	}
}

func TestUpdateAsksAgainForTheSource(t *testing.T) {
	_, u, _ := install(t)
	data := newSource(t)
	tries := 0
	u.Fetch = func(context.Context, int64) ([]byte, error) {
		tries++
		switch tries {
		case 1:
			return []byte("the old Worker's source"), nil
		case 2:
			return nil, errors.New("connection reset")
		}
		return data, nil
	}
	if err := u.Update(context.Background(), idOf(data)); err != nil || tries != 3 {
		t.Fatalf("%d tries: %v", tries, err)
	}
}

func TestUpdateStopsAskingForTheSource(t *testing.T) {
	_, u, calls := install(t)
	tries := 0
	u.Fetch = func(context.Context, int64) ([]byte, error) {
		tries++
		return []byte("the old Worker's source"), nil
	}
	if err := u.Update(context.Background(), idOf(newSource(t))); err == nil || tries != downloadTries || len(*calls) != 0 {
		t.Fatalf("%d tries, ran %v: %v", tries, *calls, err)
	}

	// Being told to stop ends the wait between tries.
	defer func(d time.Duration) { firstWait = d }(firstWait)
	firstWait = time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	u.Fetch = func(context.Context, int64) ([]byte, error) {
		time.AfterFunc(10*time.Millisecond, cancel)
		return nil, errors.New("connection reset")
	}
	if err := u.Update(ctx, idOf(newSource(t))); !errors.Is(err, context.Canceled) {
		t.Fatalf("%v", err)
	}
}

func TestUpdateClearsOldLeftovers(t *testing.T) {
	root, u, _ := install(t)
	os.MkdirAll(filepath.Join(root, "src.new", "stale"), 0o755)
	os.WriteFile(filepath.Join(root, "runner.new"), []byte("stale"), 0o755)
	data := newSource(t)
	u.Fetch = func(context.Context, int64) ([]byte, error) { return data, nil }
	if err := u.Update(context.Background(), idOf(data)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "src", "stale")); err == nil {
		t.Error("a stale directory came along")
	}
	leftovers(t, root)
}

func TestUpdateWithoutAnInstalledSource(t *testing.T) {
	root, u, _ := install(t)
	os.RemoveAll(filepath.Join(root, "src"))
	data := newSource(t)
	u.Fetch = func(context.Context, int64) ([]byte, error) { return data, nil }
	if err := u.Update(context.Background(), idOf(data)); err != nil {
		t.Fatal(err)
	}
	if read(t, filepath.Join(root, "src", "main.go")) != "new" {
		t.Error("the source was not installed")
	}
}

func TestRunCommandQuotesTheEnd(t *testing.T) {
	err := runCommand(context.Background(), t.TempDir(), nil, "sh", "-c", "echo aaa; echo the end >&2; exit 3")
	if err == nil || !strings.Contains(err.Error(), "the end") || !strings.Contains(err.Error(), "exit status 3") {
		t.Errorf("err = %v", err)
	}
}
