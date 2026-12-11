package runloop

import (
	"bytes"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/video"
)

// clip makes a five second test video with a recording time (UTC), or skips the test without ffmpeg.
func clip(t *testing.T) []byte { return clipWith(t) }

// clipWith is clip with more ffmpeg options (metadata).
func clipWith(t *testing.T, extra ...string) []byte {
	t.Helper()
	if err := video.Available(); err != nil {
		t.Skip(err)
	}
	p := filepath.Join(t.TempDir(), "in.mp4")
	args := append([]string{"-nostdin", "-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=5",
		"-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-metadata", "creation_time=2023-05-06T07:08:09Z"}, extra...)
	out, err := exec.Command("ffmpeg", append(args, p)...).CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg: %v\n%s", err, out)
	}
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestVideoMakesPostersPreviewAndMetadata(t *testing.T) {
	fw := newFake(t)
	fw.addVideo(1, clip(t))
	g := newRig(t, fw, nil, Config{Kinds: []string{"video"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["video"] != "done" || p.thumb != "done" {
		t.Fatalf("%v %v", p.state, p.thumb)
	}
	for size, edge := range map[string]int{"lg": 320, "sm": 320} {
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(fw.thumbs[p.dropbox+"/"+size]))
		if err != nil || cfg.Width != edge || cfg.Height != 240 { // never enlarged
			t.Errorf("%s poster: %v %+v", size, err, cfg)
		}
		if fw.thumbVer[p.dropbox+"/"+size] != "v1" {
			t.Errorf("%s not uploaded for the claimed version", size)
		}
	}
	if c := fw.previews[p.dropbox]; len(c) < 12 || string(c[4:8]) != "ftyp" || fw.previewVer[p.dropbox] != "v1" {
		t.Errorf("preview: %d bytes", len(c))
	}
	m := p.meta
	if m["kind"] != "video" || m["width"] != 320.0 || m["height"] != 240.0 || m["preview"] != true || m["recorded"] != "2023-05-06T07:08:09" || m["recorded_offset"] != nil {
		t.Errorf("finish args %v", m)
	}
	if d, _ := m["duration"].(float64); d < 4.9 || d > 5.1 {
		t.Errorf("duration %v", m["duration"])
	}
}

func TestVideoFinishesWithoutTheMetadataTheWorkerRefuses(t *testing.T) {
	fw := newFake(t)
	fw.addVideo(1, clip(t))
	fw.mutate(func() { fw.refuseMeta = true })
	g := newRig(t, fw, nil, Config{Kinds: []string{"video"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["video"] != "done" || p.meta["recorded"] != nil || p.meta["duration"] != nil || p.meta["width"] != 320.0 || len(fw.callsOf("Finish")) != 2 {
		t.Errorf("%v %v", p.state, p.meta)
	}
}

func TestVideoThatCannotBeReadFailsLikeAFailedRender(t *testing.T) {
	if err := video.Available(); err != nil {
		t.Skip(err)
	}
	fw := newFake(t)
	fw.addVideo(1, []byte("this is not a video, it is text"))
	fw.addVideo(2, nil)
	g := newRig(t, fw, nil, Config{Kinds: []string{"video"}, StopAfter: 2})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	fails := fw.callsOf("Fail")
	if len(fails) != 2 {
		t.Fatalf("%d failures", len(fails))
	}
	for _, c := range fails {
		e := c.args["error"].(string)
		if c.args["kind"] != "video" || e == "" || strings.Contains(e, "secret=abc") {
			t.Errorf("fail %v", c.args)
		}
	}
	for _, id := range []int64{1, 2} {
		if p := fw.photo(id); p.state["video"] == "done" || p.thumb != "unsupported" || len(fw.thumbs[p.dropbox+"/lg"]) != 0 {
			t.Errorf("photo %d: %v %v", id, p.state, p.thumb)
		}
	}
}

func TestVideoIsNotClaimedUnlessAskedFor(t *testing.T) {
	fw := newFake(t)
	fw.addVideo(1, []byte("x"))
	fw.addRenderPhoto(2, testJPEG(50, 50))
	g := newRig(t, fw, nil, Config{Kinds: []string{"render"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if fw.photo(2).state["render"] != "done" || fw.photo(1).tries["video"] != 0 {
		t.Errorf("a runner without the video kind claimed a video: %v", fw.photo(1).tries)
	}
	for _, c := range fw.callsOf("Claim") {
		for _, k := range c.args["kinds"].([]any) {
			if k == "video" {
				t.Errorf("claimed %v", c.args["kinds"])
			}
		}
	}
}

func TestVideoFinishArgs(t *testing.T) {
	it := item{PhotoID: 7, Attempt: 2, Version: "vv"}
	d := 61.5
	zone := time.FixedZone("", -7*3600)
	got := videoFinish(it, video.Info{Duration: &d, Width: 1080, Height: 1920, Recorded: time.Date(2023, 5, 6, 7, 8, 9, 0, zone), RecordedZone: true}, true)
	want := map[string]any{"kind": "video", "photo_id": int64(7), "attempt": 2, "version": "vv", "width": 1080, "height": 1920, "preview": true,
		"duration": 61.5, "recorded": "2023-05-06T07:08:09", "recorded_offset": "-07:00"}
	if len(got) != len(want) {
		t.Fatalf("%v", got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s: %v, want %v", k, got[k], v)
		}
	}
	// UTC only: no zone is said, and the time is UTC whatever the zone it was parsed in.
	got = videoFinish(it, video.Info{Width: 10, Height: 20, Recorded: time.Date(2023, 5, 6, 7, 8, 9, 0, zone)}, false)
	if got["recorded"] != "2023-05-06T14:08:09" || got["recorded_offset"] != nil || got["duration"] != nil || got["preview"] != false {
		t.Errorf("%v", got)
	}
	// An implausible time (a camera that never had its clock set) is not sent.
	got = videoFinish(it, video.Info{Width: 10, Height: 20, Recorded: time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC)}, false)
	if got["recorded"] != nil || got["recorded_offset"] != nil {
		t.Errorf("%v", got)
	}
}

func TestVideoReportsItsLocation(t *testing.T) {
	fw := newFake(t)
	fw.addVideo(1, clipWith(t, "-metadata", "location=+37.3349-122.0090/"))
	g := newRig(t, fw, nil, Config{Kinds: []string{"video"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	m := fw.photo(1).meta
	if m["lat"] != 37.3349 || m["lon"] != -122.0090 {
		t.Errorf("finish args %v", m)
	}
}

func TestVideoWithoutALocationReportsNone(t *testing.T) {
	fw := newFake(t)
	fw.addVideo(1, clip(t))
	g := newRig(t, fw, nil, Config{Kinds: []string{"video"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if m := fw.photo(1).meta; m["lat"] != nil || m["lon"] != nil {
		t.Errorf("finish args %v", m)
	}
}

func TestVideoFinishesWithoutTheLocationTheWorkerRefuses(t *testing.T) {
	fw := newFake(t)
	fw.addVideo(1, clipWith(t, "-metadata", "location=+37.3349-122.0090/"))
	fw.mutate(func() { fw.refuseMeta = true })
	g := newRig(t, fw, nil, Config{Kinds: []string{"video"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if p := fw.photo(1); p.state["video"] != "done" || p.meta["lat"] != nil || p.meta["lon"] != nil || len(fw.callsOf("Finish")) != 2 {
		t.Errorf("%v %v", p.state, p.meta)
	}
}

func TestLocateReadsTheLocationAndNothingElse(t *testing.T) {
	fw := newFake(t)
	fw.addLocatedVideo(1, clipWith(t, "-metadata", "location=+37.3349-122.0090/"))
	fw.addLocatedVideo(2, clip(t))
	fw.addVideo(3, clip(t)) // its video work is still pending: not for locate
	g := newRig(t, fw, nil, Config{Kinds: []string{"locate"}, StopAfter: 2})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["locate"] != "done" || p.meta["kind"] != "locate" || p.meta["lat"] != 37.3349 || p.meta["lon"] != -122.0090 {
		t.Errorf("%v %v", p.state, p.meta)
	}
	if q := fw.photo(2); q.state["locate"] != "done" || q.meta["lat"] != nil || q.meta["lon"] != nil {
		t.Errorf("a video with no location finishes with none: %v %v", q.state, q.meta)
	}
	if fw.photo(3).tries["locate"] != 0 || len(fw.thumbs) != 0 || len(fw.previews) != 0 {
		t.Errorf("locate must not touch a video it is not asked for, or upload anything")
	}
}

func TestLocateFinishesWithoutTheLocationTheWorkerRefuses(t *testing.T) {
	fw := newFake(t)
	fw.addLocatedVideo(1, clipWith(t, "-metadata", "location=+37.3349-122.0090/"))
	fw.mutate(func() { fw.refuseMeta = true })
	g := newRig(t, fw, nil, Config{Kinds: []string{"locate"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if p := fw.photo(1); p.state["locate"] != "done" || p.meta["lat"] != nil || len(fw.callsOf("Finish")) != 2 {
		t.Errorf("%v %v", p.state, p.meta)
	}
}

func TestLocateOfAFileThatIsNotAVideoFails(t *testing.T) {
	fw := newFake(t)
	fw.addLocatedVideo(1, []byte("this is not a video, it is text"))
	g := newRig(t, fw, nil, Config{Kinds: []string{"locate"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	fails := fw.callsOf("Fail")
	if len(fails) != 1 || fails[0].args["kind"] != "locate" || strings.Contains(fails[0].args["error"].(string), "secret=abc") {
		t.Errorf("fails %v", fails)
	}
	if fw.photo(1).state["locate"] == "done" {
		t.Error("done")
	}
}

func TestVideoFinishCarriesTheLocation(t *testing.T) {
	it := item{PhotoID: 1, Attempt: 1, Version: "v"}
	args := videoFinish(it, video.Info{Width: 2, Height: 3, Location: &video.Location{Lat: 1.5, Lon: -2.5}}, false)
	if args["lat"] != 1.5 || args["lon"] != -2.5 {
		t.Errorf("%v", args)
	}
	if args = videoFinish(it, video.Info{Width: 2, Height: 3}, false); args["lat"] != nil || args["lon"] != nil {
		t.Errorf("%v", args)
	}
}
