package runloop

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// fakeWorker implements the protocol of cloud/RUNNER.md in memory, over HTTP and a WebSocket.
type fakeWorker struct {
	t   *testing.T
	srv *httptest.Server

	mu                   sync.Mutex
	photos               map[int64]*fPhoto
	faces                map[int64]*fFace
	people               map[int64]bool
	named                map[int64]bool
	hidden               map[int64]bool
	different            [][2]int64 // decisions in the order they were made, low id first
	noRepresentatives    bool       // the Worker does not know Representatives
	noMerge              bool       // automatic merging is switched off
	hasPeople            bool       // the Worker answers PullPeople
	simGen               int64      // the live generation
	simLive              []map[string]any
	simStage             map[int64][]map[string]any
	simCalls             int
	merges               []map[string]any  // applied automatic merges
	thumbs               map[string][]byte // "<dropbox id>/<size>" -> version tag "|" bytes
	thumbVer             map[string]string
	previews             map[string][]byte // "<dropbox id>" -> the clip
	previewVer           map[string]string
	crops                map[int64][]byte
	calls                []fCall
	gets                 []string // thumbnails asked for, as "<dropbox id>/<size>"
	rev                  int64
	nextFace, nextPerson int64
	conns                []*websocket.Conn
	accepts              int
	noSocket             bool          // /runner/ws answers 404
	waitCh               chan struct{} // a wake for /runner/wait
	waits                int           // requests to /runner/wait
	waitStatus           int           // when not 0, /runner/wait answers this
	refuseMeta           bool          // Finish answers invalid when it carries exif_original
	rpcHTTP              int           // calls that came by POST /runner/rpc
	rpcWS                int
	failMethods          map[string]bool     // calls of these methods answer an error
	failPull             bool                // PullFaces answers an error
	pulls                int                 // PullFaces calls so far
	rejectSince          bool                // PullFaces answers invalid to any watermark but "" (a cache the Worker no longer accepts)
	failPullNth          int                 // when not 0, the PullFaces call with this number (from 1) answers an error, once
	taken                map[int64]time.Time // photo id -> the date the Worker holds, from an EXIF source; PullFaces sends it

	reassignSeq, reassignDone, reassignClaimed, reassignTries int
	reassignAfter                                             int64
	requeued                                                  int
	report                                                    map[string]any
	source                                                    string         // the runner source this Worker says it carries
	conflictStore                                             map[int64]bool // photo ids whose next StoreFaces answers conflict
	failStatus                                                map[int64]int  // photo ids whose download answers this status
}

type fPhoto struct {
	id       int64
	dropbox  string
	thumb    string // unsupported | done
	state    map[string]string
	tries    map[string]int
	after    map[string]int64
	version  string
	size     int64
	path     string
	original []byte
	lg       []byte
	lease    int64 // overrides the claim's lease when not 0 (ms from now)
	meta     map[string]any
	errs     map[string]string
	perm     map[string]bool
	model    string
	isVideo  bool
}

type fFace struct {
	model             string
	id, photo, person int64
	by                string
	rejected          map[int64]bool
	vec               []float32
	rev               int64
	gone              bool
	score             float64
}

type fCall struct {
	method string
	args   map[string]any
}

const fakeToken = "test-token"

func newFake(t *testing.T) *fakeWorker {
	f := &fakeWorker{t: t, photos: map[int64]*fPhoto{}, faces: map[int64]*fFace{}, people: map[int64]bool{}, named: map[int64]bool{}, hidden: map[int64]bool{}, simStage: map[int64][]map[string]any{}, thumbs: map[string][]byte{},
		waitCh: make(chan struct{}, 1), thumbVer: map[string]string{}, previews: map[string][]byte{}, previewVer: map[string]string{}, crops: map[int64][]byte{}, conflictStore: map[int64]bool{}, failStatus: map[int64]int{}, taken: map[int64]time.Time{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/runner/rpc", f.auth(f.handleRPC))
	mux.HandleFunc("/runner/ws", f.auth(f.handleWS))
	mux.HandleFunc("/runner/wait", f.auth(f.handleWait))
	mux.HandleFunc("/runner/thumb/", f.auth(f.handleThumb))
	mux.HandleFunc("/runner/preview/", f.auth(f.handlePreview))
	mux.HandleFunc("/runner/face/", f.auth(f.handleFace))
	mux.HandleFunc("/dl/", f.handleDownload)
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeWorker) auth(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+fakeToken {
			w.WriteHeader(401)
			io.WriteString(w, `{"error":"unauthorized"}`)
			return
		}
		h(w, r)
	}
}

func (f *fakeWorker) now() int64 { return time.Now().UnixMilli() }

// ---- seeding ----

func newPhoto(id int64) *fPhoto {
	return &fPhoto{id: id, dropbox: fmt.Sprintf("id:p%d", id), version: fmt.Sprintf("v%d", id), state: map[string]string{"render": "pending", "faces": "pending", "video": "pending", "locate": "done", "embed": "pending"},
		tries: map[string]int{}, after: map[string]int64{}, errs: map[string]string{}, perm: map[string]bool{}}
}

// addFacesPhoto is a photo whose thumbnail exists, waiting for faces.
func (f *fakeWorker) addFacesPhoto(id int64) *fPhoto {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := newPhoto(id)
	p.thumb = "done"
	p.lg = testJPEG(300, 200)
	f.photos[id] = p
	return p
}

// addRenderPhoto is a photo Dropbox could not thumbnail, with its original.
func (f *fakeWorker) addRenderPhoto(id int64, original []byte) *fPhoto {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := newPhoto(id)
	p.thumb = "unsupported"
	p.original, p.size, p.path = original, int64(len(original)), fmt.Sprintf("/Camera/IMG_%d.jpg", id)
	f.photos[id] = p
	return p
}

// addVideo is a video the Worker wants a poster, a preview and metadata of, with its original.
func (f *fakeWorker) addVideo(id int64, original []byte) *fPhoto {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := newPhoto(id)
	p.thumb, p.isVideo = "unsupported", true
	p.original, p.size, p.path = original, int64(len(original)), fmt.Sprintf("/Camera/MOV_%d.mov", id)
	f.photos[id] = p
	return p
}

// addLocatedVideo is a video already indexed, whose poster is done and whose position the Worker wants read.
func (f *fakeWorker) addLocatedVideo(id int64, original []byte) *fPhoto {
	p := f.addVideo(id, original)
	f.mu.Lock()
	defer f.mu.Unlock()
	p.thumb = "done"
	p.state["video"], p.state["locate"] = "done", "pending"
	return p
}

// addFace puts a face straight into the Worker's store.
func (f *fakeWorker) addFace(photo, person int64, by string, vec []float32) *fFace {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextFace++
	f.rev++
	fc := &fFace{id: f.nextFace, photo: photo, person: person, by: by, vec: vec, rev: f.rev, rejected: map[int64]bool{}, score: 0.9, model: "buffalo_l@test"}
	f.faces[fc.id] = fc
	if person != 0 {
		f.people[person] = true
	}
	return fc
}

// setTaken gives the photo a date the way the Worker would hold one: PullFaces sends it with every face of the photo.
func (f *fakeWorker) setTaken(photo int64, t time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.taken[photo] = t
}

func (f *fakeWorker) addPerson(id int64) { f.mu.Lock(); f.people[id] = true; f.mu.Unlock() }

// addNamed is a person with a name.
func (f *fakeWorker) addNamed(id int64) {
	f.mu.Lock()
	f.people[id], f.named[id] = true, true
	f.mu.Unlock()
}

func testJPEG(w, h int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{uint8(x), uint8(y), 128, 255})
		}
	}
	var b bytes.Buffer
	jpeg.Encode(&b, img, nil)
	return b.Bytes()
}

// vec is a unit vector near axis dir; seed makes small differences.
func vec(dir int, seed int) []float32 {
	v := make([]float32, 512)
	v[dir] = 1
	v[100+seed%300] += 0.05 * float32(1+seed%7)
	var s float64
	for _, x := range v {
		s += float64(x * x)
	}
	for i := range v {
		v[i] /= float32(math.Sqrt(s))
	}
	return v
}

func b64(v []float32) string {
	b := make([]byte, 4*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint32(b[4*i:], math.Float32bits(x))
	}
	return base64.StdEncoding.EncodeToString(b)
}

// ---- inspection ----

func (f *fakeWorker) callsOf(method string) []fCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []fCall
	for _, c := range f.calls {
		if c.method == method {
			out = append(out, c)
		}
	}
	return out
}

func (f *fakeWorker) photo(id int64) *fPhoto {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := *f.photos[id]
	cp := func(m map[string]string) map[string]string {
		out := map[string]string{}
		for k, v := range m {
			out[k] = v
		}
		return out
	}
	c.state, c.errs = cp(c.state), cp(c.errs)
	tries, after, perm := map[string]int{}, map[string]int64{}, map[string]bool{}
	for k, v := range c.tries {
		tries[k] = v
	}
	for k, v := range c.after {
		after[k] = v
	}
	for k, v := range c.perm {
		perm[k] = v
	}
	c.tries, c.after, c.perm = tries, after, perm
	return &c
}

func (f *fakeWorker) face(id int64) fFace {
	f.mu.Lock()
	defer f.mu.Unlock()
	return *f.faces[id]
}

func (f *fakeWorker) liveFaces() []*fFace {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*fFace
	for _, fc := range f.faces {
		if !fc.gone {
			c := *fc
			out = append(out, &c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
}

func (f *fakeWorker) mutate(fn func()) { f.mu.Lock(); fn(); f.mu.Unlock() }

// wake pushes {"wake":true} to the runner's socket.
func (f *fakeWorker) wake() {
	f.pushWait()
	f.mu.Lock()
	conns := append([]*websocket.Conn(nil), f.conns...)
	f.mu.Unlock()
	for _, c := range conns {
		c.Write(context.Background(), websocket.MessageText, []byte(`{"wake":true}`))
	}
}

// pushSource sends {"source": id} to the runner's socket and remembers it as the wanted one.
func (f *fakeWorker) pushSource(id string) {
	f.mu.Lock()
	f.source = id
	conns := append([]*websocket.Conn(nil), f.conns...)
	f.mu.Unlock()
	for _, c := range conns {
		c.Write(context.Background(), websocket.MessageText, []byte(`{"source":"`+id+`"}`))
	}
}

// dropSockets closes every socket the way a dead network would.
func (f *fakeWorker) dropSockets() {
	f.mu.Lock()
	conns := f.conns
	f.conns = nil
	f.mu.Unlock()
	for _, c := range conns {
		c.CloseNow()
	}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ---- HTTP ----

type rpcErr struct{ Code, Message string }

func (f *fakeWorker) handleRPC(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	var req struct {
		Method string         `json:"method"`
		Args   map[string]any `json:"args"`
	}
	json.Unmarshal(body, &req)
	f.mu.Lock()
	f.rpcHTTP++
	f.mu.Unlock()
	json.NewEncoder(w).Encode(f.call(req.Method, req.Args))
}

func (f *fakeWorker) handleWS(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	no := f.noSocket
	f.mu.Unlock()
	if no {
		http.NotFound(w, r)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	c.SetReadLimit(8 << 20)
	f.mu.Lock()
	for _, old := range f.conns {
		old.Close(websocket.StatusNormalClosure, "replaced")
	}
	f.conns = []*websocket.Conn{c}
	f.accepts++
	f.mu.Unlock()
	for {
		_, data, err := c.Read(context.Background())
		if err != nil {
			return
		}
		if string(data) == "ping" {
			c.Write(context.Background(), websocket.MessageText, []byte("pong"))
			continue
		}
		var req struct {
			ID     *int64         `json:"id"`
			Method string         `json:"method"`
			Args   map[string]any `json:"args"`
		}
		json.Unmarshal(data, &req)
		f.mu.Lock()
		f.rpcWS++
		f.mu.Unlock()
		out := f.call(req.Method, req.Args)
		out["id"] = req.ID
		b, _ := json.Marshal(out)
		c.Write(context.Background(), websocket.MessageText, b)
	}
}

func (f *fakeWorker) handleThumb(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/runner/thumb/"), "/")
	if len(parts) != 2 {
		http.NotFound(w, r)
		return
	}
	key := parts[0] + "/" + parts[1]
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.Method {
	case "GET":
		f.gets = append(f.gets, key)
		var data []byte
		for _, p := range f.photos {
			if p.dropbox == parts[0] && parts[1] == "lg" && p.lg != nil {
				data = p.lg
			}
		}
		if data == nil {
			data = f.thumbs[key]
		}
		if data == nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Write(data)
	case "PUT":
		var p *fPhoto
		for _, c := range f.photos {
			if c.dropbox == parts[0] {
				p = c
			}
		}
		waiting := p != nil && (p.state["render"] == "pending" && !p.isVideo || p.state["video"] == "pending" && p.isVideo)
		if p == nil || p.thumb != "unsupported" || !waiting || p.version != r.URL.Query().Get("version") {
			w.WriteHeader(409)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if len(body) < 4 || body[0] != 0xff || body[1] != 0xd8 || body[2] != 0xff {
			w.WriteHeader(400)
			return
		}
		f.thumbs[key], f.thumbVer[key] = body, p.version
		io.WriteString(w, `{"ok":true}`)
	}
}

// handlePreview takes the hover clip of a video that is being worked on.
func (f *fakeWorker) handlePreview(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/runner/preview/")
	f.mu.Lock()
	defer f.mu.Unlock()
	var p *fPhoto
	for _, c := range f.photos {
		if c.dropbox == id {
			p = c
		}
	}
	if r.Method != "PUT" || p == nil || !p.isVideo || p.state["video"] != "pending" || p.version != r.URL.Query().Get("version") {
		w.WriteHeader(409)
		return
	}
	body, _ := io.ReadAll(r.Body)
	if len(body) < 12 || string(body[4:8]) != "ftyp" || r.Header.Get("Content-Type") != "video/mp4" {
		w.WriteHeader(400)
		return
	}
	f.previews[id], f.previewVer[id] = body, p.version
	io.WriteString(w, `{"ok":true}`)
}

func (f *fakeWorker) handleFace(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(strings.TrimPrefix(r.URL.Path, "/runner/face/"), 10, 64)
	f.mu.Lock()
	defer f.mu.Unlock()
	fc := f.faces[id]
	if fc == nil || fc.gone {
		w.WriteHeader(404)
		return
	}
	body, _ := io.ReadAll(io.LimitReader(r.Body, 256<<10+1))
	if len(body) < 4 || body[0] != 0xff || body[1] != 0xd8 || body[2] != 0xff {
		w.WriteHeader(400)
		return
	}
	f.crops[id] = body
	io.WriteString(w, `{"ok":true}`)
}

func (f *fakeWorker) handleDownload(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(strings.TrimPrefix(r.URL.Path, "/dl/"), 10, 64)
	f.mu.Lock()
	p, status := f.photos[id], f.failStatus[id]
	f.mu.Unlock()
	if status != 0 {
		w.WriteHeader(status)
		return
	}
	if p == nil {
		http.NotFound(w, r)
		return
	}
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(p.original)) // with Range, as Dropbox does
}

// ---- the protocol ----

func fail(code, msg string) map[string]any {
	return map[string]any{"error": map[string]any{"code": code, "message": msg}}
}

func num(a map[string]any, k string) int64 { v, _ := a[k].(float64); return int64(v) }

func (f *fakeWorker) call(method string, a map[string]any) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, fCall{method, a})
	var res any
	var errv map[string]any
	switch {
	case f.failMethods[method]:
		errv = fail("invalid", "the Worker is unwell")
	default:
		res, errv = f.dispatch(method, a)
	}
	if errv != nil {
		return errv
	}
	return map[string]any{"result": res}
}

func (f *fakeWorker) dispatch(method string, a map[string]any) (res any, errv map[string]any) {
	switch method {
	case "Claim":
		res = f.claim(a)
	case "Finish":
		res, errv = f.finish(a)
	case "Fail":
		res, errv = f.failCall(a)
	case "StoreFaces":
		res, errv = f.storeFaces(a)
	case "RequeueFaces":
		res = map[string]any{"requeued": f.requeued}
	case "OriginalLink":
		p := f.photos[num(a, "photo_id")]
		if p == nil {
			errv = fail("not_found", "no such photo")
		} else {
			res = map[string]any{"url": fmt.Sprintf("%s/dl/%d?secret=abc", f.srv.URL, p.id)}
		}
	case "PullFaces":
		f.pulls++
		if since, _ := a["since"].(string); f.rejectSince && since != "" {
			errv = fail("invalid", "since: not a watermark")
		} else if f.failPull || (f.failPullNth > 0 && f.pulls == f.failPullNth) {
			errv = fail("invalid", "the Worker is unwell")
		} else {
			res, errv = f.pull(a)
		}
	case "Assign":
		res = f.assign(a)
		if m, ok := res.(map[string]any); ok && m["error"] != nil {
			errv, res = m, nil
		}
	case "Clusters":
		res = f.clusters(a)
	case "Report":
		f.report = a
		res = f.hints()
	case "Release":
		res, errv = f.releaseOrExtend(a, false)
	case "Extend":
		res, errv = f.releaseOrExtend(a, true)
	case "SimilarityReplace":
		res, errv = f.similarityReplace(a)
	case "PullPeople":
		if !f.hasPeople {
			errv = fail("invalid", "unknown method PullPeople")
		} else {
			res = f.pullPeople(a)
		}
	case "Representatives":
		if f.noRepresentatives {
			errv = fail("invalid", "unknown method Representatives")
		} else {
			stored := 0
			for _, raw := range a["people"].([]any) {
				p := raw.(map[string]any)
				if len(p["faces"].([]any)) > 12 || len(p["core"].([]any)) > 5 {
					errv = fail("invalid", "too many faces")
				}
				stored++
			}
			res = map[string]any{"stored": stored, "skipped": 0}
		}
	case "PullDifferent":
		res = f.pullDifferent(a)
	case "ProposeMerges":
		res = f.proposeMerges(a)
	default:
		errv = fail("invalid", "unknown method "+method)
	}
	return res, errv
}

func (f *fakeWorker) queued(p *fPhoto, kind string) bool {
	if p.state[kind] != "pending" {
		return false
	}
	switch kind {
	case "render":
		return p.thumb == "unsupported" && !p.isVideo
	case "video":
		return p.isVideo
	case "locate":
		return p.isVideo && p.state["video"] == "done"
	}
	return p.thumb == "done" && !p.isVideo
}

func (f *fakeWorker) claim(a map[string]any) map[string]any {
	limit := int(num(a, "limit"))
	if limit == 0 {
		limit = 1
	}
	lease := num(a, "lease_s") * 1000
	t := f.now()
	items := []map[string]any{}
	var next *int64
	soonest := func(at int64) {
		if next == nil || at < *next {
			next = &at
		}
	}
	kinds, _ := a["kinds"].([]any)
	for _, k := range kinds {
		kind := k.(string)
		if kind == "reassign" {
			if f.reassignSeq > f.reassignDone && f.reassignAfter <= t {
				if len(items) < limit {
					f.reassignTries++
					f.reassignClaimed = f.reassignSeq
					f.reassignAfter = t + lease
					items = append(items, map[string]any{"kind": "reassign", "attempt": f.reassignTries, "lease_until": t + lease})
				}
			} else if f.reassignSeq > f.reassignDone {
				soonest(f.reassignAfter)
			}
			continue
		}
		ids := []int64{}
		for id := range f.photos {
			ids = append(ids, id)
		}
		sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
		for _, id := range ids {
			p := f.photos[id]
			if !f.queued(p, kind) {
				continue
			}
			if p.after[kind] > t {
				soonest(p.after[kind])
				continue
			}
			if len(items) >= limit {
				continue
			}
			p.tries[kind]++
			l := lease
			if p.lease != 0 {
				l = p.lease
			}
			p.after[kind] = t + l
			it := map[string]any{"kind": kind, "photo_id": p.id, "dropbox_id": p.dropbox, "version": p.version, "attempt": p.tries[kind], "lease_until": t + l}
			if kind == "render" || kind == "video" || kind == "locate" {
				it["path"], it["size"] = p.path, p.size
			} else {
				it["width"], it["height"] = nil, nil
			}
			items = append(items, it)
		}
	}
	h := f.hints()
	return map[string]any{"items": items, "next_at": next, "reassign_ready": h["reassign_ready"], "auto_merge": h["auto_merge"], "source": h["source"]}
}

func (f *fakeWorker) hints() map[string]any {
	ready := f.reassignSeq > f.reassignDone && f.reassignAfter <= f.now()
	h := map[string]any{"reassign_ready": ready, "auto_merge": !f.noMerge}
	if f.source != "" {
		h["source"] = f.source
	}
	return h
}

// releaseOrExtend is Release and Extend: stale claims are listed, the rest applied.
func (f *fakeWorker) releaseOrExtend(a map[string]any, extend bool) (any, map[string]any) {
	raw, _ := a["items"].([]any)
	if len(raw) == 0 || len(raw) > 100 {
		return nil, fail("invalid", "items: expected 1 to 100 claims")
	}
	lease := num(a, "lease_s") * 1000
	if lease == 0 {
		lease = 600_000
	}
	t := f.now()
	extended, stale := []map[string]any{}, []map[string]any{}
	released := 0
	for i, r := range raw {
		c := r.(map[string]any)
		kind, _ := c["kind"].(string)
		if kind == "reassign" {
			if int(num(c, "attempt")) != f.reassignTries || f.reassignClaimed <= f.reassignDone {
				stale = append(stale, map[string]any{"index": i, "message": "reassign claimed again"})
				continue
			}
			if extend {
				f.reassignAfter = max(f.reassignAfter, t+lease)
				extended = append(extended, map[string]any{"index": i, "lease_until": f.reassignAfter})
			} else {
				f.reassignTries--
				f.reassignAfter = 0
				released++
			}
			continue
		}
		p, e := f.current(kind, c)
		if e != nil {
			stale = append(stale, map[string]any{"index": i, "message": e["error"].(map[string]any)["message"]})
			continue
		}
		if extend {
			p.after[kind] = max(p.after[kind], t+lease)
			extended = append(extended, map[string]any{"index": i, "lease_until": p.after[kind]})
		} else {
			p.tries[kind]--
			p.after[kind] = 0
			released++
		}
	}
	if extend {
		return map[string]any{"extended": extended, "stale": stale}, nil
	}
	return map[string]any{"released": released, "stale": stale}, nil
}

func (f *fakeWorker) similarityReplace(a map[string]any) (any, map[string]any) {
	gen := num(a, "generation")
	if gen <= 0 {
		return nil, fail("invalid", "generation")
	}
	if gen == f.simGen {
		return nil, fail("conflict", "that generation is live")
	}
	pairs, _ := a["pairs"].([]any)
	if len(pairs) > 500 {
		return nil, fail("invalid", "pairs: at most 500")
	}
	f.simCalls++
	stored := 0
	for _, raw := range pairs {
		p := raw.(map[string]any)
		sc, _ := p["score"].(float64)
		fa, _ := p["faces_a"].([]any)
		fb, _ := p["faces_b"].([]any)
		if sc < 0 || sc > 1 || len(fa) > 8 || len(fb) > 8 {
			return nil, fail("invalid", "pair out of range")
		}
		if num(p, "person_a") == num(p, "person_b") || !f.people[num(p, "person_a")] || !f.people[num(p, "person_b")] {
			continue
		}
		f.simStage[gen] = append(f.simStage[gen], p)
		stored++
	}
	final, _ := a["final"].(bool)
	if final {
		f.simGen, f.simLive = gen, f.simStage[gen]
		f.simStage = map[int64][]map[string]any{}
	}
	return map[string]any{"stored": stored, "skipped": len(pairs) - stored, "live": final}, nil
}

func (f *fakeWorker) pullDifferent(a map[string]any) map[string]any {
	since, _ := a["since"].(string)
	from, _ := strconv.Atoi(since)
	limit := int(num(a, "limit"))
	out := []map[string]any{}
	for i := from; i < len(f.different) && len(out) < limit; i++ {
		out = append(out, map[string]any{"person_a": f.different[i][0], "person_b": f.different[i][1]})
	}
	next := from + len(out)
	return map[string]any{"pairs": out, "next": strconv.Itoa(next), "more": next < len(f.different)}
}

func (f *fakeWorker) pullPeople(a map[string]any) map[string]any {
	ids := []int64{}
	for id := range f.people {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	out := []map[string]any{}
	for _, id := range ids {
		out = append(out, map[string]any{"id": id, "named": f.named[id], "hidden": f.hidden[id]})
	}
	return map[string]any{"people": out, "next": "1", "more": false}
}

func (f *fakeWorker) isDifferent(a, b int64) bool {
	if a > b {
		a, b = b, a
	}
	for _, d := range f.different {
		if d == [2]int64{a, b} {
			return true
		}
	}
	return false
}

func (f *fakeWorker) faceCount(p int64) int {
	n := 0
	for _, fc := range f.faces {
		if !fc.gone && fc.person == p {
			n++
		}
	}
	return n
}

// proposeMerges applies cloud/src/worker/merging.ts's rules.
func (f *fakeWorker) proposeMerges(a map[string]any) map[string]any {
	list, _ := a["merges"].([]any)
	applied, refused := []map[string]any{}, []map[string]any{}
	for i, raw := range list {
		m := raw.(map[string]any)
		x, y := num(m, "person_a"), num(m, "person_b")
		reason := ""
		var from, into int64
		switch {
		case f.noMerge:
			reason = "disabled"
		case x == y:
			reason = "same"
		case !f.people[x] || !f.people[y]:
			reason = "no_such_person"
		case f.hidden[x] || f.hidden[y]:
			reason = "hidden"
		case f.named[x] && f.named[y]:
			reason = "both_named"
		case f.isDifferent(x, y):
			reason = "different"
		default:
			for _, fc := range f.faces {
				if !fc.gone && (fc.rejected[x] && fc.person == y || fc.rejected[y] && fc.person == x) {
					reason = "rejected"
				}
			}
		}
		if reason == "" {
			switch {
			case f.named[x]:
				from, into = y, x
			case f.named[y]:
				from, into = x, y
			case f.faceCount(x) > f.faceCount(y) || f.faceCount(x) == f.faceCount(y) && x < y:
				from, into = y, x
			default:
				from, into = x, y
			}
			n := f.faceCount(from)
			f.rev++
			for _, fc := range f.faces {
				if !fc.gone && fc.person == from {
					fc.person, fc.rev = into, f.rev
				}
			}
			delete(f.people, from)
			f.merges = append(f.merges, map[string]any{"from": from, "into": into, "score": m["score"]})
			applied = append(applied, map[string]any{"from": from, "into": into, "faces": n})
			continue
		}
		refused = append(refused, map[string]any{"index": i, "reason": reason})
	}
	return map[string]any{"enabled": !f.noMerge, "applied": applied, "refused": refused}
}

func (f *fakeWorker) current(kind string, a map[string]any) (*fPhoto, map[string]any) {
	p := f.photos[num(a, "photo_id")]
	if p == nil || !f.queued(p, kind) {
		return nil, fail("conflict", "not waiting for "+kind)
	}
	if v, _ := a["version"].(string); v != p.version {
		return nil, fail("conflict", "new content")
	}
	if int(num(a, "attempt")) != p.tries[kind] {
		return nil, fail("conflict", fmt.Sprintf("claimed again (attempt %d)", p.tries[kind]))
	}
	return p, nil
}

func (f *fakeWorker) finish(a map[string]any) (any, map[string]any) {
	switch a["kind"] {
	case "embed":
		p, e := f.current("embed", a)
		if e != nil {
			return nil, e
		}
		vec, _ := a["embedding"].(string)
		if b, err := base64.StdEncoding.DecodeString(vec); err != nil || len(b) != 768*4 {
			return nil, fail("invalid", "embedding: expected 3072 bytes")
		}
		p.meta, p.state["embed"] = a, "done"
		return map[string]any{}, nil
	case "reassign":
		if int(num(a, "attempt")) != f.reassignTries || f.reassignClaimed <= f.reassignDone {
			return nil, fail("conflict", "reassign claimed again")
		}
		f.reassignDone = f.reassignClaimed
		if f.reassignSeq <= f.reassignDone {
			f.reassignAfter = 0
		}
		return map[string]any{}, nil
	case "render":
		p, e := f.current("render", a)
		if e != nil {
			return nil, e
		}
		for _, s := range []string{"lg", "sm"} {
			if f.thumbVer[p.dropbox+"/"+s] != p.version {
				return nil, fail("invalid", "the "+s+" thumbnail is not uploaded")
			}
		}
		if _, ok := a["exif_original"]; ok && f.refuseMeta {
			return nil, fail("invalid", "exif_original: not a plausible date")
		}
		p.meta = a
		p.thumb, p.state["render"] = "done", "done"
		f.wakeLocked()
		return map[string]any{}, nil
	case "video":
		p, e := f.current("video", a)
		if e != nil {
			return nil, e
		}
		for _, s := range []string{"lg", "sm"} {
			if f.thumbVer[p.dropbox+"/"+s] != p.version {
				return nil, fail("invalid", "the "+s+" thumbnail is not uploaded")
			}
		}
		if a["preview"] == true && f.previewVer[p.dropbox] != p.version {
			return nil, fail("invalid", "the preview is not uploaded")
		}
		if _, ok := a["recorded"]; ok && f.refuseMeta {
			return nil, fail("invalid", "recorded: not a plausible date")
		}
		p.meta = a
		p.thumb, p.state["video"] = "done", "done"
		return map[string]any{}, nil
	case "locate":
		p, e := f.current("locate", a)
		if e != nil {
			return nil, e
		}
		if _, ok := a["lat"]; ok && f.refuseMeta {
			return nil, fail("invalid", "lat: not a latitude")
		}
		p.meta = a
		p.state["locate"] = "done"
		return map[string]any{}, nil
	case "faces":
		p, e := f.current("faces", a)
		if e != nil {
			return nil, e
		}
		for _, fc := range f.faces {
			if fc.photo == p.id && !fc.gone && f.crops[fc.id] == nil {
				return nil, fail("invalid", fmt.Sprintf("no crop uploaded for face %d", fc.id))
			}
		}
		p.state["faces"], p.model = "done", a["model"].(string)
		return map[string]any{}, nil
	}
	return nil, fail("invalid", "unknown kind")
}

// pushWait raises the wake a long poll is waiting for (or will find).
func (f *fakeWorker) pushWait() {
	select {
	case f.waitCh <- struct{}{}:
	default:
	}
}

// handleWait is the long poll: it holds the request briefly (the Worker holds 25 s).
func (f *fakeWorker) handleWait(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.waits++
	status := f.waitStatus
	f.mu.Unlock()
	if status != 0 {
		w.WriteHeader(status)
		return
	}
	select {
	case <-f.waitCh:
		io.WriteString(w, `{"wake":true}`)
	case <-time.After(100 * time.Millisecond):
		io.WriteString(w, `{"wake":false}`)
	case <-r.Context().Done():
	}
}

// wakeLocked pushes a wake without waiting for the lock.
func (f *fakeWorker) wakeLocked() {
	f.pushWait()
	conns := append([]*websocket.Conn(nil), f.conns...)
	go func() {
		for _, c := range conns {
			c.Write(context.Background(), websocket.MessageText, []byte(`{"wake":true}`))
		}
	}()
}

func (f *fakeWorker) failCall(a map[string]any) (any, map[string]any) {
	kind, _ := a["kind"].(string)
	if kind == "reassign" {
		f.reassignAfter = f.now() + 60_000
		return map[string]any{"state": "pending", "retry_at": f.reassignAfter}, nil
	}
	p, e := f.current(kind, a)
	if e != nil {
		return nil, e
	}
	p.errs[kind] = a["error"].(string)
	perm, _ := a["permanent"].(bool)
	p.perm[kind] = perm
	if perm || p.tries[kind] >= 5 {
		p.state[kind], p.after[kind] = "failed", 0
		return map[string]any{"state": "failed", "retry_at": nil}, nil
	}
	p.after[kind] = f.now() + 60_000
	return map[string]any{"state": "pending", "retry_at": p.after[kind]}, nil
}

func (f *fakeWorker) storeFaces(a map[string]any) (any, map[string]any) {
	p, e := f.current("faces", a)
	if e != nil {
		return nil, e
	}
	if f.conflictStore[p.id] {
		delete(f.conflictStore, p.id)
		return nil, fail("conflict", "claimed again")
	}
	f.rev++
	for _, fc := range f.faces {
		if fc.photo == p.id && !fc.gone {
			fc.gone, fc.rev, fc.vec = true, f.rev, nil
		}
	}
	out := []map[string]any{}
	list, _ := a["faces"].([]any)
	for _, raw := range list {
		m := raw.(map[string]any)
		box := m["box"].(map[string]any)
		if box["x"].(float64)+box["w"].(float64) > 1.001 {
			return nil, fail("invalid", "box extends past the image")
		}
		b, err := base64.StdEncoding.DecodeString(m["embedding"].(string))
		if err != nil || len(b) != 2048 {
			return nil, fail("invalid", "embedding")
		}
		v := make([]float32, 512)
		var s float64
		for i := range v {
			v[i] = math.Float32frombits(binary.LittleEndian.Uint32(b[4*i:]))
			s += float64(v[i] * v[i])
		}
		if math.Abs(math.Sqrt(s)-1) > 0.02 {
			return nil, fail("invalid", "norm")
		}
		f.nextFace++
		model, _ := a["model"].(string)
		fc := &fFace{id: f.nextFace, photo: p.id, vec: v, rev: f.rev, rejected: map[int64]bool{}, score: m["det_score"].(float64), model: model}
		f.faces[fc.id] = fc
		out = append(out, map[string]any{"id": fc.id, "person_id": nil, "assigned_by": nil})
	}
	return map[string]any{"faces": out}, nil
}

func (f *fakeWorker) pull(a map[string]any) (any, map[string]any) {
	since, _ := a["since"].(string)
	limit := int(num(a, "limit"))
	emb := a["embeddings"] != false
	var wr, wid int64
	if since != "" {
		if _, err := fmt.Sscanf(since, "%d:%d", &wr, &wid); err != nil {
			return nil, fail("invalid", "since")
		}
	}
	var all []*fFace
	for _, fc := range f.faces {
		if fc.rev > wr || fc.rev == wr && fc.id > wid {
			all = append(all, fc)
		}
	}
	sort.Slice(all, func(i, j int) bool {
		return all[i].rev < all[j].rev || all[i].rev == all[j].rev && all[i].id < all[j].id
	})
	more := len(all) > limit
	if more {
		all = all[:limit]
	}
	out := []map[string]any{}
	next := since
	for _, fc := range all {
		next = fmt.Sprintf("%d:%d", fc.rev, fc.id)
		if fc.gone {
			out = append(out, map[string]any{"id": fc.id, "gone": true})
			continue
		}
		rej := []int64{}
		for p := range fc.rejected {
			rej = append(rej, p)
		}
		e := map[string]any{"id": fc.id, "photo_id": fc.photo, "model": nilIfEmpty(fc.model), "person_id": nilIf0(fc.person), "assigned_by": nilIfEmpty(fc.by), "rejected": rej}
		if t, ok := f.taken[fc.photo]; ok {
			e["taken_at"], e["taken_source"] = t.UTC().Format("2006-01-02T15:04:05Z"), "exif_original"
		} else {
			e["taken_at"], e["taken_source"] = nil, nil
		}
		if emb {
			e["embedding"] = b64(fc.vec)
		}
		out = append(out, e)
	}
	return map[string]any{"faces": out, "next": next, "more": more}, nil
}

func nilIf0(v int64) any {
	if v == 0 {
		return nil
	}
	return v
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (f *fakeWorker) assign(a map[string]any) map[string]any {
	list, _ := a["assignments"].([]any)
	applied := 0
	skipped := []map[string]any{}
	for _, raw := range list {
		m := raw.(map[string]any)
		id, person := num(m, "face_id"), num(m, "person_id")
		if sc, ok := m["score"].(float64); !ok || sc < -1 || sc > 1 {
			return map[string]any{"error": fail("invalid", "score: expected a number from -1 to 1")["error"]}
		}
		fc := f.faces[id]
		reason := ""
		switch {
		case fc == nil || fc.gone:
			reason = "no_such_face"
		case fc.by == "user":
			reason = "user_assigned"
		case !f.people[person]:
			reason = "no_such_person"
		case fc.rejected[person]:
			reason = "rejected"
		case fc.person == person:
			reason = "unchanged"
		}
		if reason != "" {
			skipped = append(skipped, map[string]any{"face_id": id, "reason": reason})
			continue
		}
		f.rev++
		fc.person, fc.by, fc.rev = person, "auto", f.rev
		applied++
	}
	return map[string]any{"applied": applied, "skipped": skipped}
}

func (f *fakeWorker) clusters(a map[string]any) map[string]any {
	groups, _ := a["groups"].([]any)
	created := []map[string]any{}
	skipped := []map[string]any{}
	for i, g := range groups {
		var eligible []int64
		for _, v := range g.([]any) {
			fc := f.faces[int64(v.(float64))]
			if fc != nil && !fc.gone && fc.person == 0 && fc.by == "" {
				eligible = append(eligible, fc.id)
			}
		}
		if len(eligible) < 5 {
			skipped = append(skipped, map[string]any{"index": i, "eligible": len(eligible)})
			continue
		}
		f.nextPerson++
		person := 1000 + f.nextPerson
		f.people[person] = true
		f.rev++
		for _, id := range eligible {
			fc := f.faces[id]
			fc.person, fc.by, fc.rev = person, "auto", f.rev
		}
		created = append(created, map[string]any{"person_id": person, "face_ids": eligible})
	}
	return map[string]any{"created": created, "skipped": skipped}
}
