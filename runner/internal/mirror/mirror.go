// Package mirror keeps every face's embedding in memory, in step with the
// Worker's through PullFaces, and in a local cache file so that a restart pulls
// only what changed. The cache is disposable: if it is missing, damaged or made
// for another face model, the mirror starts empty and pulls everything.
package mirror

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"

	"github.com/frioux/photos/runner/internal/cluster"
)

// Dim is the length of an embedding.
const Dim = 512

// Face is what the runner knows of one face.
type Face struct {
	ID, Photo int64
	// Person is 0 when the face has none (people ids start at 1).
	Person int64
	// By is "auto", "user" or "": a user's decision is never overridden. A face
	// with no Person and By "user" was rejected by a user.
	By       string
	Rejected []int64
	Vec      []float32
}

// Decided is true for a face a user has decided about.
func (f *Face) Decided() bool { return f.By == "user" }

// Unassigned is true for a face nobody has placed.
func (f *Face) Unassigned() bool { return f.Person == 0 && f.By == "" }

// Entry is one face of a PullFaces page.
type Entry struct {
	ID        int64   `json:"id"`
	Gone      bool    `json:"gone"`
	Photo     int64   `json:"photo_id"`
	Person    *int64  `json:"person_id"`
	By        *string `json:"assigned_by"`
	Rejected  []int64 `json:"rejected"`
	Embedding string  `json:"embedding"`
}

// Page is a PullFaces result.
type Page struct {
	Faces []Entry `json:"faces"`
	Next  string  `json:"next"`
	More  bool    `json:"more"`
}

// PullFunc is PullFaces.
type PullFunc func(ctx context.Context, since string, limit int, embeddings bool) (Page, error)

// Mirror is the in-memory index. It is safe for concurrent use.
type Mirror struct {
	path  string
	model string

	mu         sync.Mutex
	faces      map[int64]*Face
	watermark  string
	reindexing bool
	dirty      bool
	loaded     bool // the first Sync after Open still pulls vectors for what changed while away
	assigned   []cluster.Assigned
	assignedOK bool
}

// Open loads the cache at path if it was written for model; otherwise the mirror
// is empty. The returned note says why a cache was not used, or "".
func Open(path, model string) (m *Mirror, note string) {
	m = &Mirror{path: path, model: model, faces: map[int64]*Face{}}
	f, err := os.Open(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			note = "face cache unreadable: " + err.Error()
		}
		return m, note
	}
	defer f.Close()
	gotModel, watermark, reindexing, faces, err := read(bufio.NewReaderSize(f, 1<<20))
	switch {
	case err != nil:
		return m, "face cache damaged, rebuilding: " + err.Error()
	case gotModel != model:
		return m, fmt.Sprintf("face cache was made by %q, not %q: rebuilding", gotModel, model)
	}
	m.faces, m.watermark, m.reindexing, m.loaded = faces, watermark, reindexing, true
	return m, ""
}

// Len is the number of faces held.
func (m *Mirror) Len() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.faces)
}

// Watermark is the PullFaces watermark ("" before the first pull).
func (m *Mirror) Watermark() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.watermark
}

// Reindexing says that faces of another model may still be held: the model was
// changed deliberately and the queue is not yet drained.
func (m *Mirror) Reindexing() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.reindexing
}

// SetReindexing records it.
func (m *Mirror) SetReindexing(v bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.reindexing != v {
		m.reindexing, m.dirty = v, true
	}
}

// Get returns a copy of the face's record (the vector is shared, never written).
func (m *Mirror) Get(id int64) (Face, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f, ok := m.faces[id]
	if !ok {
		return Face{}, false
	}
	return *f, true
}

// Put adds or replaces a face the runner has just stored.
func (m *Mirror) Put(f Face) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.faces[f.ID] = &f
	m.touch()
}

// SetAuto records an assignment the Worker applied.
func (m *Mirror) SetAuto(faceID, person int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if f, ok := m.faces[faceID]; ok && !f.Decided() {
		f.Person, f.By = person, "auto"
		m.touch()
	}
}

func (m *Mirror) touch() { m.dirty, m.assignedOK = true, false }

// Snapshot returns the assigned faces (those with a person, auto or user) as the
// neighbour corpus, and every face that is not decided by a user (unassigned or
// auto-assigned), in id order. The slices are copies of references; the vectors
// are shared and never written.
func (m *Mirror) Snapshot() (assigned []cluster.Assigned, movable []Face) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.assignedOK {
		m.assigned = m.assigned[:0]
		for _, f := range m.faces {
			if f.Person != 0 {
				m.assigned = append(m.assigned, cluster.Assigned{ID: f.ID, Vec: f.Vec, Person: f.Person})
			}
		}
		sort.Slice(m.assigned, func(i, j int) bool { return m.assigned[i].ID < m.assigned[j].ID })
		m.assignedOK = true
	}
	assigned = append([]cluster.Assigned(nil), m.assigned...)
	for _, f := range m.faces {
		if !f.Decided() {
			movable = append(movable, *f)
		}
	}
	sort.Slice(movable, func(i, j int) bool { return movable[i].ID < movable[j].ID })
	return assigned, movable
}

// Unassigned returns the faces nobody has placed, in id order.
func (m *Mirror) Unassigned() []Face {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Face
	for _, f := range m.faces {
		if f.Unassigned() {
			out = append(out, *f)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

const pageSize = 500

// Sync brings the mirror up to date: everything from the watermark, oldest
// change first, until there is no more. Vectors are asked for only when the
// mirror is empty or was just loaded from the cache (the faces that changed
// while away); later pages leave them out, since this runner produced them. If a
// face turns up that has no vector here (another runner made it), everything is
// pulled again from the start.
func (m *Mirror) Sync(ctx context.Context, pull PullFunc) error {
	err := m.sync(ctx, pull, false)
	if errors.Is(err, errNeedAll) {
		m.mu.Lock()
		m.faces, m.watermark, m.loaded = map[int64]*Face{}, "", false
		m.touch()
		m.mu.Unlock()
		err = m.sync(ctx, pull, true)
	}
	return err
}

var errNeedAll = errors.New("a face has no vector here")

func (m *Mirror) sync(ctx context.Context, pull PullFunc, all bool) error {
	m.mu.Lock()
	since := m.watermark
	withVecs := all || since == "" || m.loaded
	m.mu.Unlock()
	for {
		page, err := pull(ctx, since, pageSize, withVecs)
		if err != nil {
			return err
		}
		if err := m.apply(page, withVecs); err != nil {
			return err
		}
		since = page.Next
		m.mu.Lock()
		m.watermark = since
		m.dirty = true
		m.mu.Unlock()
		if !page.More {
			break
		}
	}
	m.mu.Lock()
	m.loaded = false
	m.mu.Unlock()
	return nil
}

func (m *Mirror) apply(page Page, withVecs bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, e := range page.Faces {
		if e.Gone {
			delete(m.faces, e.ID)
			continue
		}
		f := &Face{ID: e.ID, Photo: e.Photo, Rejected: e.Rejected}
		if e.Person != nil {
			f.Person = *e.Person
		}
		if e.By != nil {
			f.By = *e.By
		}
		if e.Embedding != "" {
			v, err := decodeVec(e.Embedding)
			if err != nil {
				return fmt.Errorf("face %d: %w", e.ID, err)
			}
			f.Vec = v
		} else if old, ok := m.faces[e.ID]; ok {
			f.Vec = old.Vec
		} else {
			return errNeedAll
		}
		m.faces[e.ID] = f
	}
	m.touch()
	return nil
}

// Save writes the cache if anything changed since the last Save.
func (m *Mirror) Save() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.dirty {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.path), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(m.path), "mirror-*.tmp")
	if err != nil {
		return err
	}
	w := bufio.NewWriterSize(f, 1<<20)
	err = write(w, m.model, m.watermark, m.reindexing, m.faces)
	if err == nil {
		err = w.Flush()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(f.Name(), m.path)
	}
	if err != nil {
		os.Remove(f.Name())
		return err
	}
	m.dirty = false
	return nil
}

// EncodeVec is an embedding as the protocol sends it: float32 little-endian, standard base64.
func EncodeVec(v []float32) string {
	b := make([]byte, 4*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint32(b[4*i:], math.Float32bits(x))
	}
	return base64.StdEncoding.EncodeToString(b)
}

func decodeVec(s string) ([]float32, error) {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	if len(b) != 4*Dim {
		return nil, fmt.Errorf("embedding is %d bytes, want %d", len(b), 4*Dim)
	}
	v := make([]float32, Dim)
	for i := range v {
		v[i] = math.Float32frombits(binary.LittleEndian.Uint32(b[4*i:]))
	}
	return v, nil
}

// ---- cache file: "PFM1", model, watermark, flags, count, then per face
// id, photo, person (int64), by (byte), rejected count and ids, vector. ----

const magic = "PFM1"

func writeString(w io.Writer, s string) error {
	if err := binary.Write(w, binary.LittleEndian, uint32(len(s))); err != nil {
		return err
	}
	_, err := io.WriteString(w, s)
	return err
}

func readString(r io.Reader) (string, error) {
	var n uint32
	if err := binary.Read(r, binary.LittleEndian, &n); err != nil {
		return "", err
	}
	if n > 1<<10 {
		return "", errors.New("string too long")
	}
	b := make([]byte, n)
	_, err := io.ReadFull(r, b)
	return string(b), err
}

var byCodes = map[string]byte{"": 0, "auto": 1, "user": 2}

func write(w io.Writer, model, watermark string, reindexing bool, faces map[int64]*Face) error {
	if _, err := io.WriteString(w, magic); err != nil {
		return err
	}
	if err := writeString(w, model); err != nil {
		return err
	}
	if err := writeString(w, watermark); err != nil {
		return err
	}
	var flags byte
	if reindexing {
		flags = 1
	}
	if _, err := w.Write([]byte{flags}); err != nil {
		return err
	}
	if err := binary.Write(w, binary.LittleEndian, uint64(len(faces))); err != nil {
		return err
	}
	ids := make([]int64, 0, len(faces))
	for id := range faces {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		f := faces[id]
		if len(f.Vec) != Dim {
			return fmt.Errorf("face %d has no vector", id)
		}
		if err := binary.Write(w, binary.LittleEndian, []int64{f.ID, f.Photo, f.Person}); err != nil {
			return err
		}
		if _, err := w.Write([]byte{byCodes[f.By]}); err != nil {
			return err
		}
		if err := binary.Write(w, binary.LittleEndian, uint32(len(f.Rejected))); err != nil {
			return err
		}
		if err := binary.Write(w, binary.LittleEndian, f.Rejected); err != nil {
			return err
		}
		if err := binary.Write(w, binary.LittleEndian, f.Vec); err != nil {
			return err
		}
	}
	return nil
}

func read(r io.Reader) (model, watermark string, reindexing bool, faces map[int64]*Face, err error) {
	head := make([]byte, len(magic))
	if _, err = io.ReadFull(r, head); err != nil || string(head) != magic {
		return "", "", false, nil, errors.New("not a face cache")
	}
	if model, err = readString(r); err != nil {
		return
	}
	if watermark, err = readString(r); err != nil {
		return
	}
	var flags [1]byte
	if _, err = io.ReadFull(r, flags[:]); err != nil {
		return
	}
	var n uint64
	if err = binary.Read(r, binary.LittleEndian, &n); err != nil {
		return
	}
	if n > 1<<26 {
		err = errors.New("implausible face count")
		return
	}
	faces = make(map[int64]*Face, n)
	names := []string{"", "auto", "user"}
	for i := uint64(0); i < n; i++ {
		var head [3]int64
		var by [1]byte
		var nrej uint32
		if err = binary.Read(r, binary.LittleEndian, &head); err != nil {
			return
		}
		if _, err = io.ReadFull(r, by[:]); err != nil || int(by[0]) >= len(names) {
			err = errors.New("bad face record")
			return
		}
		if err = binary.Read(r, binary.LittleEndian, &nrej); err != nil || nrej > 1<<16 {
			err = errors.New("bad face record")
			return
		}
		f := &Face{ID: head[0], Photo: head[1], Person: head[2], By: names[by[0]], Vec: make([]float32, Dim)}
		if nrej > 0 {
			f.Rejected = make([]int64, nrej)
			if err = binary.Read(r, binary.LittleEndian, f.Rejected); err != nil {
				return
			}
		}
		if err = binary.Read(r, binary.LittleEndian, f.Vec); err != nil {
			return
		}
		faces[f.ID] = f
	}
	return model, watermark, flags[0]&1 != 0, faces, nil
}
