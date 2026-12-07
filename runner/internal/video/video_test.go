package video

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/jpeg"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func need(t *testing.T) {
	t.Helper()
	if err := Available(); err != nil {
		t.Skip(err)
	}
}

func ffmpeg(t *testing.T, args ...string) {
	t.Helper()
	out, err := exec.Command("ffmpeg", append([]string{"-nostdin", "-hide_banner", "-v", "error", "-y"}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg: %v\n%s", err, out)
	}
}

// fixture makes a test video: secs long, w x h, extra output options.
func fixture(t *testing.T, name string, secs int, size string, extra ...string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	args := []string{"-f", "lavfi", "-i", "testsrc2=size=" + size + ":rate=25:duration=" + itoa(secs),
		"-f", "lavfi", "-i", "sine=duration=" + itoa(secs), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"}
	ffmpeg(t, append(append(args, extra...), p)...)
	return p
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func probeOf(t *testing.T, path string) probeJSON {
	t.Helper()
	out, err := exec.Command("ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path).Output()
	if err != nil {
		t.Fatal(err)
	}
	var p probeJSON
	if err := json.Unmarshal(out, &p); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestProbeRotationAndTimes(t *testing.T) {
	need(t)
	ctx := context.Background()
	p := fixture(t, "rot.mp4", 4, "320x180", "-metadata", "creation_time=2023-05-01T19:30:00Z",
		"-metadata", "com.apple.quicktime.creationdate=2023-05-01T12:30:00-0700", "-movflags", "use_metadata_tags")
	info, err := Probe(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	if info.Width != 320 || info.Height != 180 || info.Duration == nil || *info.Duration < 3.5 || *info.Duration > 4.5 {
		t.Fatalf("%+v", info)
	}
	if !info.RecordedZone || info.Recorded.Format("2006-01-02T15:04:05-0700") != "2023-05-01T12:30:00-0700" {
		t.Fatalf("recorded %v zone %v", info.Recorded, info.RecordedZone)
	}
	// Rotation metadata swaps the displayed size.
	rp := filepath.Join(t.TempDir(), "r.mp4")
	ffmpeg(t, "-display_rotation", "90", "-i", p, "-c", "copy", rp)
	info, err = Probe(ctx, rp)
	if err != nil || info.Width != 180 || info.Height != 320 {
		t.Fatalf("%+v %v", info, err)
	}
	// Z-only creation_time is UTC with no local zone.
	p2 := fixture(t, "utc.mp4", 2, "160x90", "-metadata", "creation_time=2023-05-01T19:30:00Z")
	info, err = Probe(ctx, p2)
	if err != nil || info.Recorded.IsZero() || info.RecordedZone {
		t.Fatalf("%+v %v", info, err)
	}
	// Nothing recorded stays unknown.
	p3 := fixture(t, "none.mp4", 2, "160x90", "-map_metadata", "-1", "-fflags", "+bitexact")
	info, err = Probe(ctx, p3)
	if err != nil || !info.Recorded.IsZero() {
		t.Fatalf("%+v %v", info, err)
	}
}

func TestPosterOrientedAndNotUpscaled(t *testing.T) {
	need(t)
	ctx := context.Background()
	p := fixture(t, "v.mp4", 4, "640x360")
	rp := filepath.Join(t.TempDir(), "r.mp4")
	ffmpeg(t, "-display_rotation", "90", "-i", p, "-c", "copy", rp)
	info, err := Probe(ctx, rp)
	if err != nil {
		t.Fatal(err)
	}
	data, err := Poster(ctx, rp, info, 200, 200)
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	// Portrait 360x640 fits 200x200 as 112x200.
	if b := img.Bounds(); b.Dx() < 110 || b.Dx() > 114 || b.Dy() != 200 {
		t.Fatalf("%v", b)
	}
	data, err = Poster(ctx, rp, info, 2048, 1536)
	if err != nil {
		t.Fatal(err)
	}
	img, _ = jpeg.Decode(bytes.NewReader(data))
	if b := img.Bounds(); b.Dx() != 360 || b.Dy() != 640 {
		t.Fatalf("upscaled or unrotated: %v", b)
	}
}

func checkPreview(t *testing.T, data []byte) {
	t.Helper()
	f := filepath.Join(t.TempDir(), "p.mp4")
	if err := os.WriteFile(f, data, 0o644); err != nil {
		t.Fatal(err)
	}
	p := probeOf(t, f)
	if len(p.Streams) != 1 || p.Streams[0].CodecType != "video" {
		t.Fatalf("streams %+v", p.Streams)
	}
	if p.Streams[0].Width != 320 || p.Streams[0].Height%2 != 0 {
		t.Fatalf("size %dx%d", p.Streams[0].Width, p.Streams[0].Height)
	}
	d := parseDuration(p.Format.Duration)
	if d == nil || *d < 2.5 || *d > 3.5 {
		t.Fatalf("duration %v", d)
	}
	out, _ := exec.Command("ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name,pix_fmt", "-of", "csv=p=0", f).Output()
	if strings.TrimSpace(string(out)) != "h264,yuv420p" {
		t.Fatalf("codec %q", out)
	}
	if len(data) > 400<<10 {
		t.Fatalf("%d bytes", len(data))
	}
	// faststart: moov before mdat.
	if i, j := bytes.Index(data, []byte("moov")), bytes.Index(data, []byte("mdat")); i < 0 || j < 0 || i > j {
		t.Fatal("not faststart")
	}
}

func TestPreviewLongAndShort(t *testing.T) {
	need(t)
	ctx := context.Background()
	for name, secs := range map[string]int{"long": 20, "short": 1} {
		p := fixture(t, name+".mp4", secs, "1280x720")
		info, err := Probe(ctx, p)
		if err != nil {
			t.Fatal(err)
		}
		data, err := Preview(ctx, p, info)
		if err != nil {
			t.Fatal(name, err)
		}
		if name == "short" {
			// A one second video can only give one second.
			f := filepath.Join(t.TempDir(), "s.mp4")
			os.WriteFile(f, data, 0o644)
			if d := parseDuration(probeOf(t, f).Format.Duration); d == nil || *d > 1.5 {
				t.Fatalf("short duration %v", d)
			}
			continue
		}
		checkPreview(t, data)
	}
}

func TestPreviewRotatedUpright(t *testing.T) {
	need(t)
	ctx := context.Background()
	p := fixture(t, "v.mp4", 8, "640x360")
	rp := filepath.Join(t.TempDir(), "r.mp4")
	ffmpeg(t, "-display_rotation", "90", "-i", p, "-c", "copy", rp)
	info, _ := Probe(ctx, rp)
	data, err := Preview(ctx, rp, info)
	if err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(t.TempDir(), "p.mp4")
	os.WriteFile(f, data, 0o644)
	if s := probeOf(t, f).Streams[0]; s.Width != 320 || s.Height != 568 {
		t.Fatalf("%dx%d", s.Width, s.Height)
	}
}

// A phone video has its moov atom at the end (no faststart); over Range requests
// the preview must not fetch the whole file.
func TestRemoteRangeReads(t *testing.T) {
	need(t)
	ctx := context.Background()
	p := fixture(t, "big.mp4", 60, "1920x1080", "-g", "25", "-b:v", "20M", "-vf", "noise=alls=20:allf=t")
	st, _ := os.Stat(p)
	var served atomic.Int64
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, err := os.Open(p)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		defer f.Close()
		http.ServeContent(&countWriter{ResponseWriter: w, n: &served}, r, "big.mp4", time.Time{}, f)
	}))
	// Small send buffers keep the count to what the client really read, not what
	// the kernel queued before the client closed an open-ended Range.
	srv.Config.ConnState = func(c net.Conn, s http.ConnState) {
		if tc, ok := c.(*net.TCPConn); ok && s == http.StateNew {
			tc.SetWriteBuffer(16 << 10)
		}
	}
	srv.Start()
	defer srv.Close()
	url := srv.URL + "/big.mp4"
	if i := bytes.LastIndex(mustRead(t, p), []byte("moov")); i < int(st.Size())/2 {
		t.Fatalf("moov is not at the end (%d of %d)", i, st.Size())
	}
	info, err := Probe(ctx, url)
	if err != nil || info.Duration == nil {
		t.Fatalf("%+v %v", info, err)
	}
	data, err := Preview(ctx, url, info)
	if err != nil {
		t.Fatal(err)
	}
	checkPreview(t, data)
	if _, err := Poster(ctx, url, info, 640, 480); err != nil {
		t.Fatal(err)
	}
	t.Logf("file %d bytes, served %d bytes (%.1f%%)", st.Size(), served.Load(), 100*float64(served.Load())/float64(st.Size()))
	if served.Load() > st.Size()/3 {
		t.Fatalf("fetched %d of %d bytes", served.Load(), st.Size())
	}
}

func mustRead(t *testing.T, p string) []byte {
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

type countWriter struct {
	http.ResponseWriter
	n *atomic.Int64
}

func (c *countWriter) Write(p []byte) (int, error) {
	n, err := c.ResponseWriter.Write(p)
	c.n.Add(int64(n))
	return n, err
}

func TestBadSourcesAndErrors(t *testing.T) {
	need(t)
	ctx := context.Background()
	if _, err := Probe(ctx, "-version"); err == nil {
		t.Fatal("option accepted")
	}
	if _, err := Probe(ctx, "concat:/etc/passwd"); err == nil {
		t.Fatal("concat accepted")
	}
	junk := filepath.Join(t.TempDir(), "junk.mp4")
	os.WriteFile(junk, []byte("not a video"), 0o644)
	_, err := Probe(ctx, junk)
	if err == nil || !strings.Contains(err.Error(), "<src>") {
		t.Fatalf("want masked stderr in error, got %v", err)
	}
}

func TestCancelKillsChild(t *testing.T) {
	need(t)
	// A server that never answers: the deadline must end ffprobe.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := Probe(ctx, srv.URL+"/x.mp4"); err == nil {
		t.Fatal("no error")
	}
	if time.Since(start) > 10*time.Second {
		t.Fatal("slow to cancel")
	}
}

// A child that outlives its deadline is reported as timed out, which Poster does not retry.
func TestARunPastItsDeadlineIsTimedOut(t *testing.T) {
	err := run(context.Background(), 100*time.Millisecond, "", nil, "sleep", "30")
	if !errors.Is(err, errTimedOut) {
		t.Fatalf("%v", err)
	}
	if err := run(context.Background(), time.Second, "", nil, "false"); errors.Is(err, errTimedOut) {
		t.Fatalf("a plain failure is not a timeout: %v", err)
	}
}
