// Package video makes posters, hover previews and metadata for videos with
// ffmpeg and ffprobe child processes. A source is an https URL (a Dropbox
// temporary link, which must support Range) or a local path; for a URL ffmpeg
// range-reads only what it seeks to.
package video

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	probeTimeout   = 2 * time.Minute
	posterTimeout  = 3 * time.Minute
	previewTimeout = 5 * time.Minute
	maxProbeJSON   = 4 << 20
	maxPosterBytes = 16 << 20
	maxPreviewSize = 4 << 20
	maxStderr      = 4 << 10
	whitelist      = "file,http,https,tcp,tls,crypto"
)

const installHint = "install ffmpeg with libx264: macOS `brew install ffmpeg`; Fedora/Nobara `sudo dnf install ffmpeg` (enable RPM Fusion first if it is the stripped ffmpeg-free)"

// Info is what a video file says about itself. A nil Duration or a zero
// Recorded is unknown.
type Info struct {
	Duration *float64 // seconds
	// Width and Height are the displayed size, after rotation metadata.
	Width, Height int
	// Recorded is the recording time. RecordedZone is true when the source
	// gave a local UTC offset (Apple creationdate, or a numeric offset), so
	// the wall clock is the camera's; false when it was only UTC (a trailing Z).
	Recorded     time.Time
	RecordedZone bool
	// Location is where it was recorded, from the container's location tag; nil when it has none (or 0,0).
	Location *Location
}

// Available reports whether ffmpeg and ffprobe are installed and ffmpeg has libx264.
func Available() error {
	for _, n := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(n); err != nil {
			return fmt.Errorf("%s not found on PATH: %s", n, installHint)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ffmpeg", "-hide_banner", "-encoders").Output()
	if err != nil {
		return fmt.Errorf("ffmpeg -encoders (30 s limit): %w", err)
	}
	if !bytes.Contains(out, []byte("libx264")) {
		return fmt.Errorf("ffmpeg has no libx264 encoder: %s", installHint)
	}
	return nil
}

type probeJSON struct {
	Streams []struct {
		CodecType string            `json:"codec_type"`
		Width     int               `json:"width"`
		Height    int               `json:"height"`
		Duration  string            `json:"duration"`
		Tags      map[string]string `json:"tags"`
		SideData  []struct {
			Rotation *float64 `json:"rotation"`
		} `json:"side_data_list"`
	} `json:"streams"`
	Format struct {
		Duration string            `json:"duration"`
		Tags     map[string]string `json:"tags"`
	} `json:"format"`
}

// Probe reads the duration, displayed size, recording time and location of src.
func Probe(ctx context.Context, src string) (Info, error) {
	if err := checkSrc(src); err != nil {
		return Info{}, err
	}
	var out cappedBuffer
	out.limit = maxProbeJSON
	err := run(ctx, probeTimeout, src, &out, "ffprobe", "-hide_banner", "-v", "error",
		"-protocol_whitelist", whitelist, "-print_format", "json",
		"-show_format", "-show_streams", "-i", src)
	if err != nil {
		return Info{}, err
	}
	var p probeJSON
	if err := json.Unmarshal(out.Bytes(), &p); err != nil {
		return Info{}, fmt.Errorf("ffprobe output: %w", err)
	}
	var info Info
	var tags []map[string]string
	found := false
	for _, s := range p.Streams {
		if s.CodecType != "video" || found {
			continue
		}
		found = true
		info.Width, info.Height = s.Width, s.Height
		rot := 0.0
		if v, ok := s.Tags["rotate"]; ok {
			rot, _ = strconv.ParseFloat(v, 64)
		}
		for _, sd := range s.SideData {
			if sd.Rotation != nil {
				rot = *sd.Rotation
			}
		}
		if r := int(math.Abs(math.Round(rot))) % 180; r == 90 {
			info.Width, info.Height = info.Height, info.Width
		}
		if d := parseDuration(s.Duration); d != nil {
			info.Duration = d
		}
		tags = append(tags, s.Tags)
	}
	if !found || info.Width <= 0 || info.Height <= 0 {
		return Info{}, errors.New("no video stream")
	}
	if d := parseDuration(p.Format.Duration); d != nil {
		info.Duration = d
	}
	tags = append([]map[string]string{p.Format.Tags}, tags...)
	info.Recorded, info.RecordedZone = recorded(tags)
	info.Location = location(tags)
	return info, nil
}

func parseDuration(s string) *float64 {
	d, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(d) || math.IsInf(d, 0) || d <= 0 {
		return nil
	}
	return &d
}

// recorded prefers the Apple creationdate, which carries the local offset.
func recorded(tags []map[string]string) (time.Time, bool) {
	get := func(keys ...string) string {
		for _, m := range tags {
			for k, v := range m {
				for _, want := range keys {
					if strings.EqualFold(k, want) && v != "" {
						return v
					}
				}
			}
		}
		return ""
	}
	if t, zone, ok := parseTime(get("com.apple.quicktime.creationdate")); ok {
		return t, zone
	}
	if t, zone, ok := parseTime(get("creation_time")); ok {
		return t, zone
	}
	return time.Time{}, false
}

func parseTime(s string) (time.Time, bool, bool) {
	if s == "" {
		return time.Time{}, false, false
	}
	for _, layout := range []string{
		"2006-01-02T15:04:05.999999999Z07:00", "2006-01-02T15:04:05.999999999-0700",
		"2006-01-02 15:04:05.999999999Z07:00", "2006-01-02 15:04:05.999999999-0700",
	} {
		if t, err := time.Parse(layout, s); err == nil {
			// A QuickTime epoch of zero means "never set".
			if t.Year() < 1971 {
				return time.Time{}, false, false
			}
			return t, !strings.HasSuffix(s, "Z"), true
		}
	}
	return time.Time{}, false, false
}

// Poster returns one JPEG frame from about a tenth of the way in (1s in when the
// duration is unknown), rotated upright and shrunk to fit maxW x maxH, never enlarged.
func Poster(ctx context.Context, src string, info Info, maxW, maxH int) ([]byte, error) {
	if err := checkSrc(src); err != nil {
		return nil, err
	}
	if maxW <= 0 || maxH <= 0 {
		return nil, errors.New("bad poster size")
	}
	at := 1.0
	if info.Duration != nil {
		at = *info.Duration * 0.1
	}
	vf := fmt.Sprintf("scale=w='min(iw,%d)':h='min(ih,%d)':force_original_aspect_ratio=decrease", maxW, maxH)
	data, err := encode(ctx, posterTimeout, src, "poster.jpg", maxPosterBytes, func(out string) []string {
		return []string{"-ss", secs(at), "-i", src, "-an", "-frames:v", "1", "-vf", vf, "-q:v", "3", "-fs", strconv.Itoa(maxPosterBytes), out}
	})
	if err != nil && at > 0 && !errors.Is(err, errTimedOut) {
		// A seek past the last decodable frame gives no output; try the start. A deadline is not that: a
		// second attempt would take as long again.
		data, err = encode(ctx, posterTimeout, src, "poster.jpg", maxPosterBytes, func(out string) []string {
			return []string{"-i", src, "-an", "-frames:v", "1", "-vf", vf, "-q:v", "3", "-fs", strconv.Itoa(maxPosterBytes), out}
		})
	}
	return data, err
}

// Preview returns a muted H.264 MP4 of about three seconds, three one-second
// segments at roughly 15%, 50% and 85% of the duration, 320 pixels wide. A video
// of under four seconds (or of unknown length) gives its first three seconds.
func Preview(ctx context.Context, src string, info Info) ([]byte, error) {
	if err := checkSrc(src); err != nil {
		return nil, err
	}
	const filter = "fps=12,scale=w='trunc(min(320,iw)/2)*2':h=-2,format=yuv420p"
	var in []string
	var vf string
	if info.Duration == nil || *info.Duration < 4 {
		in = []string{"-t", "3", "-i", src}
		vf = filter
	} else {
		d := *info.Duration
		for _, f := range []float64{0.15, 0.5, 0.85} {
			in = append(in, "-ss", secs(math.Min(d*f, d-1)), "-t", "1", "-i", src)
		}
		vf = "[0:v][1:v][2:v]concat=n=3:v=1:a=0," + filter
	}
	return encode(ctx, previewTimeout, src, "preview.mp4", maxPreviewSize, func(out string) []string {
		args := append([]string{}, in...)
		args = append(args, "-an")
		if len(in) > 6 {
			args = append(args, "-filter_complex", vf)
		} else {
			args = append(args, "-vf", vf)
		}
		return append(args, "-c:v", "libx264", "-profile:v", "main", "-preset", "fast", "-crf", "30",
			"-movflags", "+faststart", "-fs", strconv.Itoa(maxPreviewSize), "-f", "mp4", out)
	})
}

func secs(f float64) string { return strconv.FormatFloat(math.Max(f, 0), 'f', 3, 64) }

// checkSrc keeps src from being read as an option.
func checkSrc(src string) error {
	if src == "" || strings.HasPrefix(src, "-") {
		return errors.New("bad video source")
	}
	return nil
}

// encode runs ffmpeg with the options args(out) builds and returns the bytes of
// out, a file in a fresh temporary directory (mp4 faststart needs a seekable output).
func encode(ctx context.Context, timeout time.Duration, src, name string, limit int64, args func(out string) []string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "video-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	out := filepath.Join(dir, name)
	all := append([]string{"-nostdin", "-hide_banner", "-v", "error", "-protocol_whitelist", whitelist, "-y"}, args(out)...)
	if err := run(ctx, timeout, src, nil, "ffmpeg", all...); err != nil {
		return nil, err
	}
	st, err := os.Stat(out)
	if err != nil || st.Size() == 0 {
		return nil, errors.New("ffmpeg produced no output")
	}
	if st.Size() >= limit {
		return nil, fmt.Errorf("ffmpeg output is over the %d byte cap", limit)
	}
	return os.ReadFile(out)
}

// run runs a child in its own process group with a hard deadline. Errors carry the
// tail of stderr with src (a secret link) masked.
func run(ctx context.Context, timeout time.Duration, src string, stdout *cappedBuffer, name string, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 5 * time.Second
	errBuf := cappedBuffer{limit: maxStderr, truncate: true}
	cmd.Stderr = &errBuf
	if stdout != nil {
		cmd.Stdout = stdout
	}
	err := cmd.Run()
	if err == nil {
		return nil
	}
	msg := strings.ReplaceAll(strings.TrimSpace(errBuf.String()), src, "<src>")
	switch {
	case ctx.Err() != nil && errors.Is(context.Cause(ctx), context.DeadlineExceeded):
		err = errTimedOut
	case ctx.Err() != nil:
		err = ctx.Err()
	case errors.Is(err, errCapped):
		err = errors.New("output over the size cap")
	}
	if msg != "" {
		return fmt.Errorf("%s: %w: %s", name, err, msg)
	}
	return fmt.Errorf("%s: %w", name, err)
}

var (
	errCapped   = errors.New("capped")
	errTimedOut = errors.New("timed out")
)

// cappedBuffer holds at most limit bytes. Past that it keeps the first limit
// bytes and drops the rest when truncate is set (stderr), else it fails the write.
type cappedBuffer struct {
	bytes.Buffer
	limit    int
	truncate bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		if !b.truncate {
			return 0, errCapped
		}
		p2 := p[:max(0, b.limit-b.Len())]
		b.Buffer.Write(p2)
		return len(p), nil
	}
	return b.Buffer.Write(p)
}
