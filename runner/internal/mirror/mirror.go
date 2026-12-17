// Package mirror keeps every face's embedding in memory, in step with the
// Worker's through PullFaces, and in a local cache file so that a restart pulls
// only what changed. Every face carries the model that made it, and only faces
// of the mirror's own model are ever handed out for matching: embeddings of
// different models are never compared. The mirror also keeps the "different
// people" decisions (PullDifferent) beside the faces. The cache is disposable: if
// it is missing or damaged, the mirror starts empty and pulls everything.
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
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
)

// Dim is the length of an embedding.
const Dim = 512

// Face is what the runner knows of one face.
type Face struct {
	ID, Photo int64
	// Model is the face model (name@version) that made the embedding; "" is not known.
	Model string
	// Person is 0 when the face has none (people ids start at 1).
	Person int64
	// By is "auto", "user" or "": a user's decision is never overridden. A face
	// with no Person and By "user" was rejected by a user.
	By       string
	Rejected []int64
	Vec      []float32
	// Taken is the photo's date as the Worker holds it, and Source says where it came from (the Worker's
	// taken_source). Taken is the zero time when the photo has no date, or the Worker sent none or one that does
	// not parse: unknown is never a date, so check IsZero (or HasDate) before using it.
	Taken  time.Time
	Source string
}

// HasDate is true when the photo's date is known.
func (f *Face) HasDate() bool { return !f.Taken.IsZero() }

// pictureSources are the date sources that come from the picture itself, as the Worker names them (capture.ts):
// the date a camera or Dropbox read from the file's metadata (the three EXIF times, exif_modified among them, as
// the Worker counts them), a GPS fix, or a date in the file's name. The file's modified time and the upload time
// say when a file was touched or copied, not when the shot was taken, so they are left out.
var pictureSources = map[string]bool{"media_info": true, "exif_original": true, "exif_digitized": true, "exif_modified": true, "gps": true, "filename": true}

// DateTrusted is true when the face's date is known and comes from the picture itself, so that two
// photos' dates can be compared to say how far apart the shots were.
func (f *Face) DateTrusted() bool { return f.HasDate() && pictureSources[f.Source] }

// Meta is what the constrained rules know of the face: its photo, and its date when that is trusted.
func (f *Face) Meta() cluster.Meta {
	m := cluster.Meta{Photo: f.Photo}
	if f.DateTrusted() {
		m.Taken = f.Taken
	}
	return m
}

// parseTaken reads a stored taken_at: "2019-07-04T12:34:56Z" is what the Worker writes; a stamp with an offset, a
// fraction, a space for the T or no zone at all (read as UTC, the same wall-clock reading the Worker makes) is
// accepted too (to the second). Anything else is unknown (the zero time).
func parseTaken(s string) time.Time {
	s = strings.Replace(strings.TrimSpace(s), " ", "T", 1)
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC().Truncate(time.Second)
		}
	}
	return time.Time{}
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
	Model     *string `json:"model"`
	Person    *int64  `json:"person_id"`
	By        *string `json:"assigned_by"`
	Rejected  []int64 `json:"rejected"`
	Embedding string  `json:"embedding"`
	// The photo's date and where it came from; null when the photo has none (or an older Worker sends neither).
	TakenAt     *string `json:"taken_at"`
	TakenSource *string `json:"taken_source"`
}

// Page is a PullFaces result.
type Page struct {
	Faces []Entry `json:"faces"`
	Next  string  `json:"next"`
	More  bool    `json:"more"`
}

// PullFunc is PullFaces.
type PullFunc func(ctx context.Context, since string, limit int, embeddings bool) (Page, error)

// DifferentPage is a PullDifferent result.
type DifferentPage struct {
	Pairs []struct {
		A int64 `json:"person_a"`
		B int64 `json:"person_b"`
	} `json:"pairs"`
	Next string `json:"next"`
	More bool   `json:"more"`
}

// PeoplePage is a PullPeople result. The Worker's RUNNER.md does not have this call yet: the shape is the
// one the runner asks for (see its README, "Protocol gaps").
type PeoplePage struct {
	People []struct {
		ID     int64 `json:"id"`
		Named  bool  `json:"named"`
		Hidden bool  `json:"hidden"`
		Gone   bool  `json:"gone"`
	} `json:"people"`
	Next string `json:"next"`
	More bool   `json:"more"`
}

// PullPeopleFunc is PullPeople.
type PullPeopleFunc func(ctx context.Context, since string, limit int) (PeoplePage, error)

// PersonInfo is what the Worker says about a person, apart from their faces.
type PersonInfo struct{ Named, Hidden bool }

// PullDifferentFunc is PullDifferent.
type PullDifferentFunc func(ctx context.Context, since string, limit int) (DifferentPage, error)

// maxCacheAge is how old a saved cache may be and still be trusted. The Worker keeps its "gone" markers (a
// removed face, a merged person) seven days (cloud/RUNNER.md); a runner away longer must start over, so this
// stays a day short of that. Sync keeps an idle cache young.
const maxCacheAge = 6 * 24 * time.Hour

// now is the clock, replaced in tests.
var now = time.Now

// Mirror is the in-memory index. It is safe for concurrent use.
type Mirror struct {
	path  string
	model string

	mu         sync.Mutex
	faces      map[int64]*Face
	watermark  string
	different  map[[2]int64]bool // people a user said are not the same, low id first
	diffMark   string
	people     map[int64]PersonInfo
	peopleMark string
	dirty      bool
	loaded     bool // the first Sync after Open still pulls vectors for what changed while away
	assigned   []cluster.Assigned
	assignedOK bool
}

// Open loads the cache at path. model is the face model the runner uses: only
// faces made by it are handed out for matching (the cache may hold the faces of
// others while a model change drains). The returned note says why a cache was not
// used, or "".
func Open(path, model string) (m *Mirror, note string) {
	m = &Mirror{path: path, model: model, faces: map[int64]*Face{}, different: map[[2]int64]bool{}, people: map[int64]PersonInfo{}}
	// A save killed between create and rename leaves its temp file behind.
	if stale, _ := filepath.Glob(filepath.Join(filepath.Dir(path), "mirror-*.tmp")); len(stale) > 0 {
		for _, p := range stale {
			os.Remove(p)
		}
	}
	f, err := os.Open(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			note = "face cache unreadable: " + err.Error()
		}
		return m, note
	}
	defer f.Close()
	if st, err := f.Stat(); err == nil && now().Sub(st.ModTime()) > maxCacheAge {
		return m, "face cache older than the Worker's removal markers, rebuilding"
	}
	c, err := read(bufio.NewReaderSize(f, 1<<20))
	if err != nil {
		return m, "face cache damaged, rebuilding: " + err.Error()
	}
	m.faces, m.watermark, m.different, m.diffMark, m.loaded = c.faces, c.watermark, c.different, c.diffMark, true
	m.people, m.peopleMark = c.people, c.peopleMark
	return m, ""
}

// Reset forgets everything held, as an empty cache would: the next Sync pulls it all again.
func (m *Mirror) Reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.faces, m.watermark, m.loaded = map[int64]*Face{}, "", false
	m.different, m.diffMark = map[[2]int64]bool{}, ""
	m.people, m.peopleMark = map[int64]PersonInfo{}, ""
	m.touch()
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

// Model is the face model whose faces are handed out.
func (m *Mirror) Model() string { return m.model }

// Foreign is the number of faces held that another model (or none) made. They are
// kept, since the Worker still has them, but never compared: they go away as the
// photos are done again.
func (m *Mirror) Foreign() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, f := range m.faces {
		if f.Model != m.model {
			n++
		}
	}
	return n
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

// Put adds or replaces a face the runner has just stored (made by the mirror's model).
func (m *Mirror) Put(f Face) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f.Model = m.model
	m.faces[f.ID] = &f
	m.touch()
}

// MergePerson records a merge the Worker applied: the faces of from are now in
// into (who decided about each stays as it was).
func (m *Mirror) MergePerson(from, into int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, f := range m.faces {
		if f.Person == from {
			f.Person = into
		}
	}
	m.touch()
}

// SetAuto records an assignment the Worker applied.
func (m *Mirror) SetAuto(faceID, person int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if f, ok := m.faces[faceID]; ok && !f.Decided() && f.Model == m.model {
		f.Person, f.By = person, "auto"
		m.touch()
	}
}

func (m *Mirror) touch() { m.dirty, m.assignedOK = true, false }

// Assigned returns the assigned faces of the mirror's model (those with a person,
// auto or user) as the neighbour corpus, each marked as an anchor or not (see
// cluster.Assigned), in id order. The slice is kept until a face or person changes and
// shared between callers: it is read, never written, as the vectors are.
func (m *Mirror) Assigned() []cluster.Assigned {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.assignedOK {
		anchored := map[int64]bool{}
		for _, f := range m.faces {
			if f.Person != 0 && f.Decided() && f.Model == m.model {
				anchored[f.Person] = true
			}
		}
		for id, p := range m.people {
			if p.Named {
				anchored[id] = true
			}
		}
		// A new slice each time: callers may still hold the last one.
		assigned := make([]cluster.Assigned, 0, len(m.assigned))
		for _, f := range m.faces {
			if f.Person != 0 && f.Model == m.model {
				assigned = append(assigned, cluster.Assigned{ID: f.ID, Vec: f.Vec, Person: f.Person, Anchor: anchored[f.Person], Confirmed: f.Decided(), Meta: f.Meta()})
			}
		}
		sort.Slice(assigned, func(i, j int) bool { return assigned[i].ID < assigned[j].ID })
		m.assigned, m.assignedOK = slices.Clip(assigned), true
	}
	return m.assigned
}

// Movable returns every face of the mirror's model that no user decided about (unassigned or
// auto-assigned), in id order.
func (m *Mirror) Movable() []Face {
	return m.where(func(f *Face) bool { return !f.Decided() })
}

// Unassigned returns the faces of the mirror's model that nobody has placed, in id order.
func (m *Mirror) Unassigned() []Face {
	return m.where((*Face).Unassigned)
}

// where returns a copy of the record of every face of the mirror's model that keep wants, in id order
// (the vectors are shared, never written).
func (m *Mirror) where(keep func(f *Face) bool) []Face {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Face
	for _, f := range m.faces {
		if f.Model == m.model && keep(f) {
			out = append(out, *f)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// SeedFaces returns the faces of the mirror's model that are seeds (cluster.IsSeed), in id order, at most
// cluster.MaxSeeds of them: every face a user placed, whatever the size of its person, and all the faces of a person
// the owner made certain of (named, or with a face a user placed) who holds fewer than cluster.SeedMaxFaces faces.
// total says how many seeds there were before the cap (cluster.CapSeeds thins them evenly, the user-placed ones first).
func (m *Mirror) SeedFaces() (seeds []Face, total int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	held := map[int64]int{}
	sure := map[int64]bool{}
	for id, p := range m.people {
		if p.Named {
			sure[id] = true
		}
	}
	for _, f := range m.faces {
		if f.Person != 0 && f.Model == m.model {
			held[f.Person]++
			if f.Decided() {
				sure[f.Person] = true
			}
		}
	}
	var all []Face
	for _, f := range m.faces {
		if f.Person != 0 && f.Model == m.model && cluster.IsSeed(f.Decided(), sure[f.Person], held[f.Person]) {
			all = append(all, *f)
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].ID < all[j].ID })
	kept, _ := cluster.CapSeeds(len(all), cluster.MaxSeeds, func(i int) bool { return all[i].Decided() })
	for _, i := range kept {
		seeds = append(seeds, all[i])
	}
	return seeds, len(all)
}

// Faces returns a copy of the record of every face of the mirror's model, in id order (the vectors are shared,
// never written). Faces of other models are left out.
func (m *Mirror) Faces() []Face {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Face, 0, len(m.faces))
	for _, f := range m.faces {
		if f.Model == m.model {
			out = append(out, *f)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// People returns what the Worker said of each person it listed (named, hidden).
func (m *Mirror) People() map[int64]PersonInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[int64]PersonInfo, len(m.people))
	for id, p := range m.people {
		out[id] = p
	}
	return out
}

// Hidden says whether the Worker said the person is hidden (false when it has not said).
func (m *Mirror) Hidden(person int64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.people[person].Hidden
}

// SyncPeople pulls who is named and who is hidden. The error is the call's: a Worker that does not
// have PullPeople answers invalid, and the caller falls back to what faces say.
func (m *Mirror) SyncPeople(ctx context.Context, pull PullPeopleFunc) error {
	m.mu.Lock()
	since := m.peopleMark
	m.mu.Unlock()
	for {
		page, err := pull(ctx, since, 1000)
		if err != nil {
			return err
		}
		if page.More && page.Next == since {
			return errNoProgress
		}
		m.mu.Lock()
		for _, p := range page.People {
			if p.Gone {
				delete(m.people, p.ID)
			} else {
				m.people[p.ID] = PersonInfo{Named: p.Named, Hidden: p.Hidden}
			}
		}
		m.peopleMark, m.dirty = page.Next, true
		m.touch()
		m.mu.Unlock()
		since = page.Next
		if !page.More {
			return nil
		}
	}
}

// IsDifferent says whether a user decided that two people are not the same.
func (m *Mirror) IsDifferent(a, b int64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.different[pairKey(a, b)]
}

func pairKey(a, b int64) [2]int64 {
	if a > b {
		a, b = b, a
	}
	return [2]int64{a, b}
}

// SyncDifferent pulls the "different people" decisions after the watermark. Entries
// naming people who no longer exist are harmless: nothing is ever scored for them.
func (m *Mirror) SyncDifferent(ctx context.Context, pull PullDifferentFunc) error {
	m.mu.Lock()
	since := m.diffMark
	m.mu.Unlock()
	for {
		page, err := pull(ctx, since, 1000)
		if err != nil {
			return err
		}
		if page.More && page.Next == since {
			return errNoProgress
		}
		m.mu.Lock()
		for _, p := range page.Pairs {
			m.different[pairKey(p.A, p.B)] = true
		}
		m.diffMark, m.dirty = page.Next, true
		m.mu.Unlock()
		since = page.Next
		if !page.More {
			return nil
		}
	}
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
	if err == nil {
		m.keepYoung()
	}
	return err
}

// keepYoung stamps the cache file as current when it holds what the mirror does, so a week in which nothing
// changed (Save writes nothing) does not make Open refuse it. A dirty mirror is left to Save.
func (m *Mirror) keepYoung() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.dirty {
		t := now()
		os.Chtimes(m.path, t, t) // no file yet is fine
	}
}

// errNoProgress is a pull that says there is more but does not move the watermark: asking again would get the
// same page for ever. It is a plain error, so the runner treats it as temporary (no rebuild) and the caller's
// own retry pace applies.
var errNoProgress = errors.New("the Worker's watermark did not advance")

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
		if page.More && page.Next == since {
			return errNoProgress
		}
		if err := m.apply(page, withVecs); err != nil {
			return err
		}
		moved := len(page.Faces) > 0 || page.Next != since // an empty page that stands still changes nothing to save
		since = page.Next
		m.mu.Lock()
		m.watermark = since
		m.dirty = m.dirty || moved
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
		if e.Model != nil {
			f.Model = *e.Model
		}
		if e.Person != nil {
			f.Person = *e.Person
		}
		if e.TakenAt != nil {
			f.Taken = parseTaken(*e.TakenAt)
		}
		if e.TakenSource != nil && f.HasDate() {
			f.Source = *e.TakenSource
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
	if len(page.Faces) > 0 {
		m.touch()
	}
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
	err = write(w, m.watermark, m.diffMark, m.different, m.peopleMark, m.people, m.faces)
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

// ---- cache file: "PFM3", watermark, "different people" watermark, count and
// pairs, then the face count and per face id, photo, person (int64), by (byte),
// model, date source, date (unix seconds, noDate when unknown), rejected count and ids, vector. A cache of
// another version is not read: the mirror starts empty and pulls everything again. ----

const magic = "PFM3"

// noDate stands for an unknown date in the cache file.
const noDate = math.MinInt64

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

func write(w io.Writer, watermark, diffMark string, different map[[2]int64]bool, peopleMark string, people map[int64]PersonInfo, faces map[int64]*Face) error {
	if _, err := io.WriteString(w, magic); err != nil {
		return err
	}
	if err := writeString(w, watermark); err != nil {
		return err
	}
	if err := writeString(w, diffMark); err != nil {
		return err
	}
	if err := binary.Write(w, binary.LittleEndian, uint64(len(different))); err != nil {
		return err
	}
	for p := range different {
		if err := binary.Write(w, binary.LittleEndian, p[:]); err != nil {
			return err
		}
	}
	if err := writeString(w, peopleMark); err != nil {
		return err
	}
	if err := binary.Write(w, binary.LittleEndian, uint64(len(people))); err != nil {
		return err
	}
	for id, p := range people {
		var flags byte
		if p.Named {
			flags |= 1
		}
		if p.Hidden {
			flags |= 2
		}
		if err := binary.Write(w, binary.LittleEndian, id); err != nil {
			return err
		}
		if _, err := w.Write([]byte{flags}); err != nil {
			return err
		}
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
		if err := writeString(w, f.Model); err != nil {
			return err
		}
		if err := writeString(w, f.Source); err != nil {
			return err
		}
		taken := int64(noDate)
		if f.HasDate() {
			taken = f.Taken.Unix()
		}
		if err := binary.Write(w, binary.LittleEndian, taken); err != nil {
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

type cache struct {
	peopleMark          string
	people              map[int64]PersonInfo
	watermark, diffMark string
	different           map[[2]int64]bool
	faces               map[int64]*Face
}

func read(r io.Reader) (c cache, err error) {
	head := make([]byte, len(magic))
	if _, err = io.ReadFull(r, head); err != nil || string(head) != magic {
		return c, errors.New("not a face cache")
	}
	if c.watermark, err = readString(r); err != nil {
		return
	}
	if c.diffMark, err = readString(r); err != nil {
		return
	}
	var nd uint64
	if err = binary.Read(r, binary.LittleEndian, &nd); err != nil {
		return
	}
	if nd > 1<<26 {
		err = errors.New("implausible decision count")
		return
	}
	c.different = make(map[[2]int64]bool, nd)
	for i := uint64(0); i < nd; i++ {
		var p [2]int64
		if err = binary.Read(r, binary.LittleEndian, &p); err != nil {
			return
		}
		c.different[p] = true
	}
	if c.peopleMark, err = readString(r); err != nil {
		return
	}
	var np uint64
	if err = binary.Read(r, binary.LittleEndian, &np); err != nil {
		return
	}
	if np > 1<<26 {
		err = errors.New("implausible people count")
		return
	}
	c.people = make(map[int64]PersonInfo, np)
	for i := uint64(0); i < np; i++ {
		var id int64
		var fl [1]byte
		if err = binary.Read(r, binary.LittleEndian, &id); err != nil {
			return
		}
		if _, err = io.ReadFull(r, fl[:]); err != nil {
			return
		}
		c.people[id] = PersonInfo{Named: fl[0]&1 != 0, Hidden: fl[0]&2 != 0}
	}
	var n uint64
	if err = binary.Read(r, binary.LittleEndian, &n); err != nil {
		return
	}
	if n > 1<<26 {
		err = errors.New("implausible face count")
		return
	}
	c.faces = make(map[int64]*Face, n)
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
		var model string
		if model, err = readString(r); err != nil {
			return
		}
		var source string
		if source, err = readString(r); err != nil {
			return
		}
		var taken int64
		if err = binary.Read(r, binary.LittleEndian, &taken); err != nil {
			return
		}
		if err = binary.Read(r, binary.LittleEndian, &nrej); err != nil || nrej > 1<<16 {
			err = errors.New("bad face record")
			return
		}
		f := &Face{ID: head[0], Photo: head[1], Person: head[2], By: names[by[0]], Model: model, Source: source, Vec: make([]float32, Dim)}
		if taken != noDate {
			f.Taken = time.Unix(taken, 0).UTC()
		}
		if nrej > 0 {
			f.Rejected = make([]int64, nrej)
			if err = binary.Read(r, binary.LittleEndian, f.Rejected); err != nil {
				return
			}
		}
		if err = binary.Read(r, binary.LittleEndian, f.Vec); err != nil {
			return
		}
		c.faces[f.ID] = f
	}
	return c, nil
}
