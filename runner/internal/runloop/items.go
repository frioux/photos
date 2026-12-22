package runloop

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/mirror"
	"github.com/frioux/photos/runner/internal/render"
	"github.com/frioux/photos/runner/internal/video"
)

// item is one claimed piece of work.
type item struct {
	Kind       string `json:"kind"`
	PhotoID    int64  `json:"photo_id"`
	DropboxID  string `json:"dropbox_id"`
	Path       string `json:"path"`
	Size       int64  `json:"size"`
	Version    string `json:"version"`
	Attempt    int    `json:"attempt"`
	LeaseUntil int64  `json:"lease_until"`
}

// outcome of one item, for the log and the rate.
type outcome int

const (
	done      outcome = iota
	failed            // reported with Fail
	dropped           // stale (conflict): nothing to report
	abandoned         // shutdown or a game cut it short: it is given back
)

// permanentError marks a failure that retrying cannot fix (a corrupt file).
type permanentError struct{ error }

func (e permanentError) Unwrap() error { return e.error }

func permanent(format string, a ...any) error { return permanentError{fmt.Errorf(format, a...)} }

// defaultLeaseMargin is what is kept back from a lease when deciding whether an item can still be done.
const defaultLeaseMargin = 3 * time.Second

// runBatch does the items with at most Workers in flight, and returns when all
// are settled. Meanwhile the leases of what is still open are extended. Once soft
// is done, or a game starts, items not yet started are not started; whatever was not
// finished is given back with Release, so that it is claimed again at once and does
// not cost a try.
func (r *Runner) runBatch(soft, hard context.Context, items []item) {
	counts := map[string]int{}
	hs := make([]*held, len(items))
	for i, it := range items {
		counts[it.Kind]++
		hs[i] = newHeld(it, r.cfg.LeaseMargin)
	}
	for k, n := range counts {
		r.counter(k).Store(int64(n))
	}
	r.setPhase(hard, "working")
	bctx, stopBatch := r.heavyCtx(hard)
	defer stopBatch()
	keepCtx, stopKeep := context.WithCancel(hard)
	var kept sync.WaitGroup
	kept.Add(1)
	go func() { defer kept.Done(); r.keepAlive(keepCtx, hs) }()

	// The library-wide pass first: the leases of the rest are extended meanwhile.
	for _, h := range hs {
		if h.it.Kind == "reassign" {
			r.reassignItem(soft, hard, bctx, h)
			r.counter("reassign").Store(0)
		}
	}
	jobs := make(chan *held)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var newFaces []int64
	for range max(min(r.cfg.Workers, len(items)), 1) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for h := range jobs {
				it := h.it
				t0 := time.Now()
				out, ids, err := r.process(soft, hard, bctx, h)
				r.counter(it.Kind).Add(-1)
				if out == done {
					r.rep.completed(it.Kind, time.Now())
				}
				mu.Lock()
				newFaces = append(newFaces, ids...)
				mu.Unlock()
				l := r.log.With("kind", it.Kind, "photo", it.PhotoID, "ms", time.Since(t0).Milliseconds())
				switch out {
				case done:
					l.Info("done", "faces", len(ids))
				case failed:
					l.Warn("failed", "err", err)
				case dropped:
					l.Info("dropped", "why", err)
				case abandoned:
					l.Info("abandoned", "why", err)
				}
			}
		}()
	}
	for _, h := range hs {
		if h.it.Kind != "reassign" {
			jobs <- h
		}
	}
	close(jobs)
	wg.Wait()
	stopKeep()
	kept.Wait()
	r.release(hs)
	r.pending = append(r.pending, newFaces...)
	for k := range counts {
		r.counter(k).Store(0)
	}
}

func (r *Runner) counter(kind string) *atomic.Int64 {
	c, _ := r.working.LoadOrStore(kind, new(atomic.Int64))
	return c.(*atomic.Int64)
}

// process does one item and reports a failure. ids are the new faces of a faces item.
// An item that is abandoned (shutdown, a game, a lease that ended before it began) is
// left open for runBatch to give back.
func (r *Runner) process(soft, hard, bctx context.Context, h *held) (out outcome, ids []int64, err error) {
	it := h.it
	defer func() {
		// A corrupt file that panics a decoder is a failed photo, not a dead runner.
		if p := recover(); p != nil {
			r.log.Error("panic while processing", "kind", it.Kind, "photo", it.PhotoID, "panic", p, "stack", string(debug.Stack()))
			out, ids, err = failed, nil, fmt.Errorf("panic: %v", p)
			r.fail(hard, it, err, false) // our own bug is not the photo's fault: the fixed binary must reach it
			h.settle()
		}
	}()
	if soft.Err() != nil {
		return abandoned, nil, errors.New("shutting down before it was started")
	}
	if bctx.Err() != nil {
		return abandoned, nil, fmt.Errorf("not started: %w", context.Cause(bctx))
	}
	ctx, stop := h.context(bctx)
	defer stop(nil)
	if ctx.Err() != nil {
		return abandoned, nil, fmt.Errorf("its lease ran out before it was started: %w", context.Cause(ctx))
	}
	switch it.Kind {
	case "render":
		err = r.render(ctx, it)
	case "video":
		err = r.video(ctx, it)
	case "locate":
		err = r.locate(ctx, it)
	case "faces":
		ids, err = r.faces(ctx, it)
	case "embed":
		err = r.embed(ctx, it)
	default:
		err = permanent("unknown kind %q", it.Kind)
	}
	switch {
	case err == nil:
		h.settle()
		return done, ids, nil
	case cloud.IsCode(err, "conflict") || cloud.IsCode(err, "not_found") && it.Kind != "render" && it.Kind != "video" && it.Kind != "locate":
		h.settle()
		return dropped, nil, err // stale: the Worker has moved on
	case errors.Is(context.Cause(ctx), errStaleClaim):
		return dropped, nil, fmt.Errorf("the claim went stale: %w", err)
	case bctx.Err() != nil:
		return abandoned, nil, err
	case ctx.Err() != nil:
		return dropped, nil, fmt.Errorf("the lease ran out while working: %w", err)
	}
	var perm permanentError
	isPerm := errors.As(err, &perm) || cloud.IsCode(err, "not_found")
	r.fail(hard, it, err, isPerm)
	h.settle()
	return failed, nil, err
}

// fail tells the Worker the try did not work out.
func (r *Runner) fail(ctx context.Context, it item, err error, isPerm bool) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	msg := err.Error()
	if len(msg) > 300 {
		msg = msg[:300]
	}
	args := map[string]any{"kind": it.Kind, "attempt": it.Attempt, "error": msg}
	if it.Kind != "reassign" {
		args["photo_id"], args["version"], args["permanent"] = it.PhotoID, it.Version, isPerm
	}
	var res struct {
		State   string `json:"state"`
		RetryAt *int64 `json:"retry_at"`
	}
	if ferr := r.cloud.Call(ctx, "Fail", args, &res); ferr != nil {
		r.log.Warn("could not report a failure", "photo", it.PhotoID, "err", ferr)
		return
	}
	r.log.Info("failure reported", "kind", it.Kind, "photo", it.PhotoID, "permanent", isPerm, "state", res.State)
}

// ---- render ----

func (r *Runner) render(ctx context.Context, it item) error {
	var link struct {
		URL string `json:"url"`
	}
	if err := r.cloud.Call(ctx, "OriginalLink", map[string]any{"photo_id": it.PhotoID}, &link); err != nil {
		if cloud.IsCode(err, "not_found") {
			return permanent("the file is gone from Dropbox: %v", err)
		}
		return err
	}
	if it.Size > r.cfg.MaxOriginal {
		return permanent("the original is %d bytes, over the %d byte cap", it.Size, r.cfg.MaxOriginal)
	}
	t0 := time.Now()
	path, err := cloud.Download(ctx, link.URL, r.tmpDir(), r.cfg.MaxOriginal, r.cfg.Download)
	if err != nil {
		var se *cloud.StatusError
		switch {
		case errors.Is(err, cloud.ErrTooLarge):
			return permanent("the original is over the %d byte cap", r.cfg.MaxOriginal)
		case errors.As(err, &se) && (se.Status == 404 || se.Status == 410):
			return permanent("download: %v", err)
		}
		return fmt.Errorf("download: %w", err)
	}
	defer os.Remove(path)
	fetch := time.Since(t0)

	select {
	case r.cpu <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	t0 = time.Now()
	// The slot is held only for the decode and encode, and given back even if a decoder panics.
	var img *decode.Image
	var lg, sm []byte
	err = func() error {
		defer func() { <-r.cpu }()
		var err error
		img, err = decode.Open(path)
		if errors.Is(err, decode.ErrNotImage) {
			return permanent("not a decodable image: %v", err)
		}
		if err != nil {
			return fmt.Errorf("reading the original: %w", err) // the disk's trouble, not the photo's: tried again
		}
		var err1, err2 error
		lg, _, _, err1 = render.JPEG(img.RGBA, render.Lg)
		sm, _, _, err2 = render.JPEG(img.RGBA, render.Sm)
		if err := errors.Join(err1, err2); err != nil {
			return fmt.Errorf("render: %w", err)
		}
		return nil
	}()
	if err != nil {
		return err
	}
	meta := img.Meta
	img = nil
	rendered := time.Since(t0)

	t0 = time.Now()
	if err := r.cloud.PutThumb(ctx, it.DropboxID, "lg", it.Version, lg); err != nil {
		return fmt.Errorf("upload lg: %w", err)
	}
	if err := r.cloud.PutThumb(ctx, it.DropboxID, "sm", it.Version, sm); err != nil {
		return fmt.Errorf("upload sm: %w", err)
	}
	args := map[string]any{"kind": "render", "photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version}
	if meta.Width > 0 && meta.Height > 0 {
		args["width"], args["height"] = meta.Width, meta.Height
	}
	// Every date the file carries goes up; the Worker decides which to trust.
	sent := false
	for k, v := range map[string]string{"exif_original": meta.ExifOriginal, "exif_digitized": meta.ExifDigitized, "exif_modified": meta.ExifModified} {
		if plausibleTime(v) {
			args[k], sent = v, true
		}
	}
	if sent && meta.UTCOffset != "" {
		args["exif_offset"] = meta.UTCOffset
	}
	if plausibleTime(strings.TrimSuffix(meta.GPSTime, "Z")) && strings.HasSuffix(meta.GPSTime, "Z") {
		args["gps_time"] = meta.GPSTime
	}
	if g := meta.GPS; g != nil && (g.Lat != 0 || g.Lon != 0) && g.Lat >= -90 && g.Lat <= 90 && g.Lon >= -180 && g.Lon <= 180 {
		args["lat"], args["lon"] = g.Lat, g.Lon
	}
	err = r.cloud.Call(ctx, "Finish", args, nil)
	if cloud.IsCode(err, "invalid") && len(args) > 4 {
		// The thumbnails are in place; never lose them over metadata.
		r.log.Warn("the Worker refused the metadata; finishing without it", "photo", it.PhotoID, "err", err)
		err = r.cloud.Call(ctx, "Finish", map[string]any{"kind": "render", "photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version}, nil)
	}
	if err != nil {
		return err
	}
	r.log.Info("rendered", "photo", it.PhotoID, "bytes", it.Size, "fetch_ms", fetch.Milliseconds(), "render_ms", rendered.Milliseconds(), "upload_ms", time.Since(t0).Milliseconds(),
		"lg", len(lg), "sm", len(sm))
	return nil
}

// ---- video ----

// The poster is fitted into the same boxes as a photo's thumbnails.
var posterBox = map[string]int{"lg": render.Lg.LongEdge, "sm": render.Sm.LongEdge}

// video makes a poster at both thumbnail sizes, a hover preview clip and the metadata of a video, reading the
// original over its Dropbox link (ffmpeg seeks with Range; the file is never downloaded whole).
func (r *Runner) video(ctx context.Context, it item) error {
	var link struct {
		URL string `json:"url"`
	}
	if err := r.cloud.Call(ctx, "OriginalLink", map[string]any{"photo_id": it.PhotoID}, &link); err != nil {
		if cloud.IsCode(err, "not_found") {
			return permanent("the file is gone from Dropbox: %v", err)
		}
		return err
	}
	select {
	case r.cpu <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	t0 := time.Now()
	var info video.Info
	var lg, sm, clip []byte
	var previewErr error
	err := func() error {
		defer func() { <-r.cpu }()
		var err error
		if info, err = video.Probe(ctx, link.URL); err != nil {
			if strings.Contains(err.Error(), "no video stream") {
				return permanent("not a video: %v", err)
			}
			return fmt.Errorf("probe: %w", err)
		}
		if lg, err = video.Poster(ctx, link.URL, info, posterBox["lg"], posterBox["lg"]); err != nil {
			return fmt.Errorf("poster: %w", err)
		}
		if sm, err = video.Poster(ctx, link.URL, info, posterBox["sm"], posterBox["sm"]); err != nil {
			return fmt.Errorf("poster: %w", err)
		}
		// The poster is what matters: a clip that cannot be made leaves a video without a hover preview.
		if clip, previewErr = video.Preview(ctx, link.URL, info); previewErr != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}()
	if err != nil {
		return err
	}
	made := time.Since(t0)
	if previewErr != nil {
		r.log.Warn("no preview clip", "photo", it.PhotoID, "err", previewErr)
		clip = nil
	}

	t0 = time.Now()
	if err := r.cloud.PutThumb(ctx, it.DropboxID, "lg", it.Version, lg); err != nil {
		return fmt.Errorf("upload lg: %w", err)
	}
	if err := r.cloud.PutThumb(ctx, it.DropboxID, "sm", it.Version, sm); err != nil {
		return fmt.Errorf("upload sm: %w", err)
	}
	if clip != nil {
		if err := r.cloud.PutPreview(ctx, it.DropboxID, it.Version, clip); err != nil {
			return fmt.Errorf("upload preview: %w", err)
		}
	}
	args := videoFinish(it, info, clip != nil)
	err = r.cloud.Call(ctx, "Finish", args, nil)
	if cloud.IsCode(err, "invalid") && (args["recorded"] != nil || args["duration"] != nil || args["lat"] != nil) {
		// The files are in place; never lose them over a date, a length or a place.
		r.log.Warn("the Worker refused the metadata; finishing without it", "photo", it.PhotoID, "err", err)
		delete(args, "recorded")
		delete(args, "recorded_offset")
		delete(args, "duration")
		delete(args, "lat")
		delete(args, "lon")
		err = r.cloud.Call(ctx, "Finish", args, nil)
	}
	if err != nil {
		return err
	}
	r.log.Info("video", "photo", it.PhotoID, "make_ms", made.Milliseconds(), "upload_ms", time.Since(t0).Milliseconds(),
		"lg", len(lg), "sm", len(sm), "preview", len(clip))
	return nil
}

// videoFinish is the Finish call for a video: its length, displayed size, location and recording time, as the camera's
// wall clock with its zone when the file gave one, else as UTC with no zone.
func videoFinish(it item, info video.Info, preview bool) map[string]any {
	args := map[string]any{"kind": "video", "photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version,
		"width": info.Width, "height": info.Height, "preview": preview}
	if info.Duration != nil {
		args["duration"] = *info.Duration
	}
	if info.Location != nil {
		args["lat"], args["lon"] = info.Location.Lat, info.Location.Lon
	}
	if !info.Recorded.IsZero() {
		at := info.Recorded.UTC()
		if info.RecordedZone {
			at = info.Recorded
		}
		if s := at.Format("2006-01-02T15:04:05"); plausibleTime(s) {
			args["recorded"] = s
			if info.RecordedZone {
				args["recorded_offset"] = at.Format("-07:00")
			}
		}
	}
	return args
}

// locate reads where an already indexed video was recorded, from the tags of the original over its Dropbox link:
// no poster, no clip, nothing uploaded. A video with no location tag finishes with none, and the Worker marks it done.
func (r *Runner) locate(ctx context.Context, it item) error {
	var link struct {
		URL string `json:"url"`
	}
	if err := r.cloud.Call(ctx, "OriginalLink", map[string]any{"photo_id": it.PhotoID}, &link); err != nil {
		if cloud.IsCode(err, "not_found") {
			return permanent("the file is gone from Dropbox: %v", err)
		}
		return err
	}
	select {
	case r.cpu <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	info, err := func() (video.Info, error) {
		defer func() { <-r.cpu }()
		return video.Probe(ctx, link.URL)
	}()
	if err != nil {
		if strings.Contains(err.Error(), "no video stream") {
			return permanent("not a video: %v", err)
		}
		return fmt.Errorf("probe: %w", err)
	}
	args := map[string]any{"kind": "locate", "photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version}
	if info.Location != nil {
		args["lat"], args["lon"] = info.Location.Lat, info.Location.Lon
	}
	if err := r.cloud.Call(ctx, "Finish", args, nil); err != nil {
		if !cloud.IsCode(err, "invalid") || info.Location == nil {
			return err
		}
		// A place the Worker will not take is no reason to try again: finish without it.
		r.log.Warn("the Worker refused the location; finishing without it", "photo", it.PhotoID, "err", err)
		delete(args, "lat")
		delete(args, "lon")
		if err := r.cloud.Call(ctx, "Finish", args, nil); err != nil {
			return err
		}
	}
	r.log.Info("located", "photo", it.PhotoID, "found", info.Location != nil)
	return nil
}

// plausibleTime is what the Worker accepts as an EXIF date: between 1990 and 24 hours from now.
func plausibleTime(s string) bool {
	t, err := time.Parse("2006-01-02T15:04:05", s)
	return err == nil && t.Year() >= 1990 && t.Before(time.Now().Add(24*time.Hour))
}

// ---- faces ----

func (r *Runner) faces(ctx context.Context, it item) ([]int64, error) {
	t0 := time.Now()
	data, err := r.cloud.GetThumb(ctx, it.DropboxID, "lg", 16<<20)
	if err != nil {
		return nil, fmt.Errorf("fetch lg: %w", err)
	}
	fetch := time.Since(t0)

	t0 = time.Now()
	img, err := decode.DecodeUpright(data)
	if err != nil {
		return nil, permanent("the lg thumbnail is not decodable: %v", err)
	}
	var found []sentFace
	var detect time.Duration
	err = func() error {
		r.gpu.Lock()
		defer r.gpu.Unlock()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		t := time.Now()
		fs, _, err := r.det.Detect(img.RGBA)
		detect = time.Since(t)
		if err != nil {
			return fmt.Errorf("detect: %w", err)
		}
		found = toSent(fs)
		return nil
	}()
	if err != nil {
		return nil, err
	}
	decoded := time.Since(t0) - detect

	t0 = time.Now()
	model := r.det.Model()
	wire := make([]map[string]any, len(found))
	for i, f := range found {
		wire[i] = f.wire
	}
	var stored struct {
		Faces []struct {
			ID       int64   `json:"id"`
			Person   *int64  `json:"person_id"`
			Assigned *string `json:"assigned_by"`
		} `json:"faces"`
	}
	err = r.cloud.Call(ctx, "StoreFaces", map[string]any{"photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version, "model": model, "faces": wire}, &stored)
	if err != nil {
		return nil, err
	}
	if len(stored.Faces) != len(found) {
		return nil, fmt.Errorf("StoreFaces answered %d faces for %d", len(stored.Faces), len(found))
	}
	ids := make([]int64, len(found))
	for i, s := range stored.Faces {
		ids[i] = s.ID
		f := mirror.Face{ID: s.ID, Photo: it.PhotoID, Vec: found[i].vec}
		if s.Person != nil {
			f.Person = *s.Person
		}
		if s.Assigned != nil {
			f.By = *s.Assigned
		}
		r.mir.Put(f)
	}
	for i, s := range stored.Faces {
		if err := r.cloud.PutFace(ctx, s.ID, found[i].crop); err != nil {
			return nil, fmt.Errorf("upload crop %d: %w", s.ID, err)
		}
	}
	if err := r.cloud.Call(ctx, "Finish", map[string]any{"kind": "faces", "photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version, "model": model}, nil); err != nil {
		return nil, err
	}
	r.log.Info("faces", "photo", it.PhotoID, "found", len(found), "fetch_ms", fetch.Milliseconds(), "decode_ms", decoded.Milliseconds(),
		"detect_embed_ms", detect.Milliseconds(), "store_ms", time.Since(t0).Milliseconds())
	return ids, nil
}

// ---- embed ----

// The embedding model takes a 224 px square, squashed from the whole picture: the sm thumbnail has that many pixels
// on both sides unless the picture is very long, and then the lg one is fetched instead.
const embedMinSide = 224

func (r *Runner) embed(ctx context.Context, it item) error {
	var img *decode.Image
	for _, size := range []string{"sm", "lg"} {
		data, err := r.cloud.GetThumb(ctx, it.DropboxID, size, 16<<20)
		if err != nil {
			return fmt.Errorf("fetch %s: %w", size, err)
		}
		if img, err = decode.DecodeUpright(data); err != nil {
			return permanent("the %s thumbnail is not decodable: %v", size, err)
		}
		if b := img.RGBA.Bounds(); min(b.Dx(), b.Dy()) >= embedMinSide {
			break
		}
	}
	vec, err := r.cfg.Embedder.Embed(img.RGBA)
	if err != nil {
		return fmt.Errorf("embed: %w", err)
	}
	return r.cloud.Call(ctx, "Finish", map[string]any{"kind": "embed", "photo_id": it.PhotoID, "attempt": it.Attempt, "version": it.Version,
		"model": r.cfg.Embedder.Model(), "embedding": mirror.EncodeVec(vec)}, nil)
}
