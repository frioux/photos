// Package sim replays the constrained assignment, clustering and merge rules of package cluster on a mirror of the
// library, entirely in memory, and measures what comes of it. It changes nothing anywhere: the faces it reads are
// copied, and the people and groups it makes exist only in its report.
//
// A run starts by dissolving some people (their automatically assigned faces become unassigned; faces a user placed
// stay). A deterministic share of the photos with two or more faces is held out: the rules are blind to them, as if
// every face were in a photo of its own, and they are used only to score, since two faces of one held-out photo that
// end in one person are a mistake the rules could not see. Then assignment to people (of unassigned faces and of
// faces in a person already that no user placed, as run's reassign does), clustering of the unassigned faces, and
// merging of people repeat until nothing changes or the rounds run out.
package sim

import (
	"fmt"
	"hash/fnv"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

// Input is what a simulation reads: the faces of one model and what the Worker said of the people.
type Input struct {
	Faces  []mirror.Face
	People map[int64]mirror.PersonInfo
}

// World is the library prepared for runs: who was dissolved and which photos are held out. Runs do not change it.
type World struct {
	faces     []mirror.Face
	byID      map[int64]int
	people    map[int64]mirror.PersonInfo
	photos    map[int64][]int // photos with two or more faces
	start     []int64         // each face's person after dissolving
	decided   []bool          // a user placed the face
	blocked   []bool          // a user said the face is nobody (it is not assigned, clustered or compared)
	dissolved []bool
	cover     map[int]bool // the face each dissolved named person keeps as a seed when Params.Seeds is on
	anchored  map[int64]bool
	holdout   map[int64]bool
	maxPerson int64
	// Description of the setup, for the report.
	Dissolve        string
	Holdout         float64
	DissolvedPeople []int64
	DissolvedFaces  int
	HeldOutPhotos   int
	MultiFacePhotos int
	baselineTwice   int
}

// NewWorld prepares the library. dissolve is "all", "twice>=N" (people with at least N photos in which they have two
// or more faces) or a comma-separated list of person ids; "" and "none" dissolve nobody. holdout is the share of
// the multi-face photos hidden from the same-photo rules, chosen by a hash of the photo id.
func NewWorld(in Input, dissolve string, holdout float64) (*World, error) {
	w := &World{faces: in.Faces, people: in.People, byID: map[int64]int{}, photos: map[int64][]int{}, anchored: map[int64]bool{},
		holdout: map[int64]bool{}, Dissolve: dissolve, Holdout: holdout}
	n := len(w.faces)
	w.start, w.decided, w.blocked, w.dissolved = make([]int64, n), make([]bool, n), make([]bool, n), make([]bool, n)
	orig := make([]int64, n)
	for i, f := range w.faces {
		w.byID[f.ID] = i
		orig[i] = f.Person
		w.decided[i] = f.By == "user" && f.Person != 0
		w.blocked[i] = f.By == "user" && f.Person == 0
		w.maxPerson = max(w.maxPerson, f.Person)
		if f.Person != 0 && w.decided[i] {
			w.anchored[f.Person] = true
		}
		if f.Photo != 0 {
			w.photos[f.Photo] = append(w.photos[f.Photo], i)
		}
	}
	for id, p := range in.People {
		w.maxPerson = max(w.maxPerson, id)
		if p.Named {
			w.anchored[id] = true
		}
	}
	for ph, fs := range w.photos {
		if len(fs) < 2 {
			delete(w.photos, ph)
			continue
		}
		w.MultiFacePhotos++
		if holdout > 0 && float64(hash(ph)%100000) < holdout*100000 {
			w.holdout[ph] = true
		}
	}
	w.HeldOutPhotos = len(w.holdout)

	chosen, err := w.chooseDissolved(dissolve, orig)
	if err != nil {
		return nil, err
	}
	copy(w.start, orig)
	for i, f := range w.faces {
		if chosen[f.Person] && f.Person != 0 && !w.decided[i] {
			w.start[i] = 0
			w.dissolved[i] = true
			w.DissolvedFaces++
		}
	}
	for p := range chosen {
		w.DissolvedPeople = append(w.DissolvedPeople, p)
	}
	sort.Slice(w.DissolvedPeople, func(a, b int) bool { return w.DissolvedPeople[a] < w.DissolvedPeople[b] })
	// The Worker keeps the cover face of a named person a rebuild empties of faces a user placed (here the first of
	// its dissolved faces); a person with a face a user placed keeps those instead.
	w.cover = map[int]bool{}
	seen := map[int64]bool{}
	for i, f := range w.faces {
		if w.decided[i] {
			seen[f.Person] = true
		}
	}
	for i, f := range w.faces {
		if w.dissolved[i] && in.People[f.Person].Named && !seen[f.Person] {
			seen[f.Person] = true
			w.cover[i] = true
		}
	}
	w.baselineTwice = w.twice(orig)
	return w, nil
}

func hash(x int64) uint64 {
	h := fnv.New64a()
	var b [8]byte
	for i := range b {
		b[i] = byte(uint64(x) >> (8 * i))
	}
	h.Write(b[:])
	return h.Sum64()
}

func (w *World) chooseDissolved(spec string, person []int64) (map[int64]bool, error) {
	out := map[int64]bool{}
	spec = strings.TrimSpace(spec)
	switch {
	case spec == "" || spec == "none":
	case spec == "all":
		for _, p := range person {
			if p != 0 {
				out[p] = true
			}
		}
	case strings.HasPrefix(spec, "twice>="):
		n, err := strconv.Atoi(strings.TrimPrefix(spec, "twice>="))
		if err != nil || n < 1 {
			return nil, fmt.Errorf("-dissolve %q: want twice>=N with N a whole number", spec)
		}
		for p, c := range w.twicePerPerson(person) {
			if c >= n {
				out[p] = true
			}
		}
	default:
		for _, s := range strings.Split(spec, ",") {
			id, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
			if err != nil {
				return nil, fmt.Errorf("-dissolve %q: want all, twice>=N or person ids", spec)
			}
			out[id] = true
		}
	}
	return out, nil
}

// twicePerPerson counts, for each person, the photos in which they have two or more faces.
func (w *World) twicePerPerson(person []int64) map[int64]int {
	out := map[int64]int{}
	for _, fs := range w.photos {
		seen := map[int64]int{}
		for _, i := range fs {
			if person[i] != 0 {
				seen[person[i]]++
			}
		}
		for p, c := range seen {
			if c >= 2 {
				out[p]++
			}
		}
	}
	return out
}

// twice is the number of photos in which some person has two or more faces.
func (w *World) twice(person []int64) int {
	n := 0
	for _, fs := range w.photos {
		seen := map[int64]int{}
		for _, i := range fs {
			if person[i] != 0 {
				if seen[person[i]]++; seen[person[i]] == 2 {
					n++
					break
				}
			}
		}
	}
	return n
}

// Violations count the pairs of faces of held-out photos that the rules could not see and that ended in one person
// or group although their cosine is under DupSim, so they are surely two people.
type Violations struct {
	DupSim     float32 `json:"dupsim"`
	Pairs      int     `json:"pairs_both_assigned"` // all pairs of faces of held-out photos, both assigned
	Violating  int     `json:"violations"`
	Rate       float64 `json:"rate"`
	DisPairs   int     `json:"dissolved_pairs"`      // the same, pairs in which at least one face was dissolved
	DisViolate int     `json:"dissolved_violations"` // and those that violate
	DisRate    float64 `json:"dissolved_rate"`
}

// violations measures the held-out photos for an assignment; the "dissolved" figures are the pairs in which at least
// one face was dissolved.
func (w *World) violations(person []int64, dupSim float32) Violations {
	v := Violations{DupSim: dupSim}
	for ph := range w.holdout {
		fs := w.photos[ph]
		for a := 0; a < len(fs); a++ {
			for b := a + 1; b < len(fs); b++ {
				i, j := fs[a], fs[b]
				if person[i] == 0 || person[j] == 0 {
					continue
				}
				bad := person[i] == person[j] && cluster.Dot(w.faces[i].Vec, w.faces[j].Vec) < dupSim
				v.Pairs++
				if bad {
					v.Violating++
				}
				if w.dissolved[i] || w.dissolved[j] {
					v.DisPairs++
					if bad {
						v.DisViolate++
					}
				}
			}
		}
	}
	if v.Pairs > 0 {
		v.Rate = float64(v.Violating) / float64(v.Pairs)
	}
	if v.DisPairs > 0 {
		v.DisRate = float64(v.DisViolate) / float64(v.DisPairs)
	}
	return v
}

// Baseline is the library as it is now (before dissolving), measured with the given DupSim.
func (w *World) Baseline(dupSim float32) (Violations, int) {
	orig := make([]int64, len(w.faces))
	for i, f := range w.faces {
		orig[i] = f.Person
	}
	return w.violations(orig, dupSim), w.baselineTwice
}

// Params are one set of rules and thresholds. Zero values are the defaults named in each field.
type Params struct {
	SamePhoto bool          `json:"same_photo"`
	DupSim    float32       `json:"dupsim"`     // default cluster.DefaultDupSim
	Window    time.Duration `json:"window_ns"`  // 0: no date rule
	NoUndated bool          `json:"no_undated"` // undated faces take no part where a date matters

	K       int     `json:"k"`       // clustering neighbours (default cluster.DefaultClusterK)
	MinSim  float32 `json:"minsim"`  // clustering link (default cluster.DefaultClusterMinSim)
	Either  bool    `json:"either"`  // link when either face is among the other's neighbours
	MinSize int     `json:"minsize"` // smallest group (default 5)

	AssignK      int     `json:"assign_k"`      // default 5
	AssignMinSim float32 `json:"assign_minsim"` // default 0.5

	Merge         float32 `json:"merge"`           // merge score threshold; 0: no merging
	MaxShared     int     `json:"max_shared"`      // cluster.NoLimit: no limit (0 allows no shared photo)
	MaxSharedFrac float32 `json:"max_shared_frac"` // cluster.NoLimit: no limit
	MinFaces      int     `json:"merge_min_faces"` // faces taking part on each side (default 5)
	Cohesion      float32 `json:"cohesion"`        // 0: not required
	Margin        float32 `json:"margin"`          // default 0.05

	Rounds int `json:"rounds"` // default 4

	// Seeds turns on the seed rule of the run loop (cluster.SplitBySeeds) and makes each dissolved named person with no face a
	// user placed keep one face as its seed, as the Worker's rebuild does; faces a user placed are seeds of any person.
	Seeds bool `json:"seeds"`
}

func (p *Params) defaults() {
	if p.DupSim == 0 {
		p.DupSim = cluster.DefaultDupSim
	}
	if p.K == 0 {
		p.K = cluster.DefaultClusterK
	}
	if p.MinSim == 0 {
		p.MinSim = cluster.DefaultClusterMinSim
	}
	if p.MinSize == 0 {
		p.MinSize = 5
	}
	if p.AssignK == 0 {
		p.AssignK = 5
	}
	if p.AssignMinSim == 0 {
		p.AssignMinSim = 0.5
	}
	if p.MinFaces == 0 {
		p.MinFaces = cluster.DefaultMergeMinFaces
	}
	if p.Margin == 0 {
		p.Margin = cluster.DefaultMergeMargin
	}
	if p.Rounds == 0 {
		p.Rounds = 4
	}
}

// Cache keeps nearest-neighbour searches between runs: the search depends only on the pool of faces, K and the date
// rule, so runs that differ in thresholds share it.
type Cache struct {
	mu  sync.Mutex
	knn map[knnKey][][]cluster.Neighbor
}

type knnKey struct {
	k         int
	window    time.Duration
	noUndated bool
	pool      uint64
	size      int
}

// Merged is one merge the simulation applied.
type Merged struct {
	Round    int                `json:"round"`
	From     string             `json:"from"` // the smaller side, which is folded into Into
	Into     string             `json:"into"`
	FromSize int                `json:"from_faces"`
	IntoSize int                `json:"into_faces"`
	Score    cluster.MergeScore `json:"score"`
}

// Dest is where some faces went.
type Dest struct {
	Label  string `json:"destination"`
	Faces  int    `json:"faces"`
	Total  int    `json:"destination_faces"`
	Dated  int    `json:"destination_dated_faces"`
	Oldest string `json:"oldest,omitempty"`
	Newest string `json:"newest,omitempty"`
}

// PersonOutcome is where one dissolved person's faces went.
type PersonOutcome struct {
	Person       int64  `json:"person"`
	Faces        int    `json:"dissolved_faces"`
	Unassigned   int    `json:"unassigned"`
	Destinations []Dest `json:"top_destinations"`
}

// Sizes summarises a distribution of group sizes.
type Sizes struct {
	Min, Median, P90, Max int
}

// Groups say what became of the dissolved faces.
type Groups struct {
	Dissolved    int     `json:"dissolved_faces"`
	ToExisting   int     `json:"to_existing_person"`
	ToNewGroup   int     `json:"to_new_group"`
	Unassigned   int     `json:"unassigned"`
	UnassignedFr float64 `json:"unassigned_share"`
	NewGroups    int     `json:"new_groups"` // groups made that hold at least one dissolved face
	GroupSizes   Sizes   `json:"new_group_sizes"`
	Destinations int     `json:"destinations"` // people and groups that received dissolved faces
	// Cover50..Cover95 are how many destinations, largest first, hold that share of all dissolved faces (0: they
	// do not reach it, because too many faces are unassigned).
	Cover      map[string]int `json:"destinations_to_cover"`
	TopPersons []Dest         `json:"people_that_received_most"`
}

// Result is one run.
type Result struct {
	Params      Params          `json:"params"`
	Rounds      int             `json:"rounds_run"`
	Groups      Groups          `json:"dissolved_faces_became"`
	Violations  Violations      `json:"violations"`
	TwicePhotos int             `json:"photos_with_a_person_twice"`
	MergeCount  int             `json:"merges"`
	Merges      []Merged        `json:"merges_applied"`
	Outcomes    []PersonOutcome `json:"dissolved_people"`
	Seconds     float64         `json:"seconds"`
	LowestMerge []Merged        `json:"lowest_scoring_merges"`
}

func (w *World) label(p int64) string {
	switch {
	case p == 0:
		return "unassigned"
	case p <= w.maxPerson:
		return fmt.Sprintf("person %d", p)
	}
	return fmt.Sprintf("new group %d", p-w.maxPerson)
}

// Run replays the rules with params to a fixed point or p.Rounds rounds. cache may be nil. stop may be nil; when it
// returns true the run is cut short and the result is partial.
func (w *World) Run(p Params, cache *Cache, stop func() bool) Result {
	t0 := time.Now()
	p.defaults()
	n := len(w.faces)
	meta := make([]cluster.Meta, n)
	for i, f := range w.faces {
		if f.DateTrusted() {
			meta[i].Taken = f.Taken
		}
		if p.SamePhoto && !w.holdout[f.Photo] {
			meta[i].Photo = f.Photo
		}
	}
	c := cluster.Constraints{Window: p.Window, NoUndated: p.NoUndated}
	if p.SamePhoto {
		c.DupSim = p.DupSim
	}
	st := &runState{w: w, p: p, c: c, meta: meta, cur: append([]int64(nil), w.start...), next: w.maxPerson + 1,
		anchored: map[int64]bool{}, cache: cache, stop: stop}
	for k, v := range w.anchored {
		st.anchored[k] = v
	}
	if p.Seeds {
		for i := range w.cover {
			st.cur[i] = w.faces[i].Person
		}
	}
	if cache != nil && cache.knn == nil {
		cache.knn = map[knnKey][][]cluster.Neighbor{}
	}
	rounds := 0
	for rounds < p.Rounds && !st.stopped() {
		rounds++
		changed := st.assign()
		if st.cluster() {
			changed = true
		}
		if st.merge(rounds) {
			changed = true
		}
		if !changed {
			break
		}
	}
	r := Result{Params: p, Rounds: rounds, Merges: st.merges, MergeCount: len(st.merges)}
	r.Violations = w.violations(st.cur, p.DupSim)
	r.TwicePhotos = w.twice(st.cur)
	r.Groups, r.Outcomes = w.outcome(st.cur)
	low := append([]Merged(nil), st.merges...)
	sort.SliceStable(low, func(a, b int) bool { return low[a].Score.Score < low[b].Score.Score })
	r.LowestMerge = low[:min(20, len(low))]
	r.Seconds = time.Since(t0).Seconds()
	return r
}

type runState struct {
	w        *World
	p        Params
	c        cluster.Constraints
	meta     []cluster.Meta
	cur      []int64
	next     int64
	anchored map[int64]bool
	cache    *Cache
	stop     func() bool
	merges   []Merged
}

func (s *runState) stopped() bool { return s.stop != nil && s.stop() }

// unassigned lists the faces nobody has placed anywhere.
func (s *runState) unassigned() []int {
	var out []int
	for i := range s.cur {
		if s.cur[i] == 0 && !s.w.decided[i] && !s.w.blocked[i] {
			out = append(out, i)
		}
	}
	return out
}

// movable lists the faces assign offers to the matcher, as run's reassign does: every face no user placed and
// nobody ruled out, unassigned or in a person already, which is then given as the face's current person.
func (s *runState) movable() []int {
	var out []int
	for i := range s.cur {
		if !s.w.decided[i] && !s.w.blocked[i] {
			out = append(out, i)
		}
	}
	return out
}

// assign proposes a person for each movable face, unassigned or in a person already (a provisional group's faces
// may belong to a named person), and applies the proposals that change a face's person best first, each checked
// against what its person has in the photo by then.
func (s *runState) assign() bool {
	w := s.w
	var assigned []cluster.Assigned
	for i, f := range w.faces {
		if s.cur[i] != 0 {
			assigned = append(assigned, cluster.Assigned{ID: f.ID, Vec: f.Vec, Person: s.cur[i], Anchor: s.anchored[s.cur[i]], Confirmed: w.decided[i], Meta: s.meta[i]})
		}
	}
	queries := s.movable()
	if len(assigned) == 0 || len(queries) == 0 {
		return false
	}
	m := cluster.NewMatcher(assigned)
	occ := cluster.NewOccupancy(assigned)
	props := make([]cluster.Proposal, len(queries))
	ok := make([]bool, len(queries))
	parallel(len(queries), s.stop, func(k int) {
		i := queries[k]
		f := w.faces[i]
		o := cluster.AssignOptions{K: s.p.AssignK, MinSim: s.p.AssignMinSim, Self: f.ID}
		if len(f.Rejected) > 0 {
			o.Rejected = map[int64]bool{}
			for _, r := range f.Rejected {
				o.Rejected[r] = true
			}
		}
		person, sim, found := m.MatchConstrained(f.Vec, s.meta[i], s.cur[i], o, s.c, occ)
		if found && person != s.cur[i] {
			props[k], ok[k] = cluster.Proposal{ID: f.ID, Meta: s.meta[i], Vec: f.Vec, Person: person, Sim: sim}, true
		}
	})
	var list []cluster.Proposal
	for k := range props {
		if ok[k] {
			list = append(list, props[k])
		}
	}
	accepted := occ.Accept(list, s.c.DupSim)
	for _, a := range accepted {
		s.cur[w.byID[a.ID]] = a.Person
	}
	return len(accepted) > 0
}

// cluster groups the faces still unassigned.
func (s *runState) cluster() bool {
	pool := s.unassigned()
	if len(pool) < s.p.MinSize {
		return false
	}
	unassigned := len(pool)
	if s.p.Seeds {
		pool = append(pool, s.seedFaces()...)
	}
	vecs := make([][]float32, len(pool))
	metas := make([]cluster.Meta, len(pool))
	h := fnv.New64a()
	for k, i := range pool {
		vecs[k], metas[k] = s.w.faces[i].Vec, s.meta[i]
		var b [8]byte
		for x := range b {
			b[x] = byte(uint64(i) >> (8 * x))
		}
		h.Write(b[:])
	}
	key := knnKey{s.p.K, s.p.Window, s.p.NoUndated, h.Sum64(), len(pool)}
	var knn [][]cluster.Neighbor
	if s.cache != nil {
		s.cache.mu.Lock()
		knn = s.cache.knn[key]
		s.cache.mu.Unlock()
	}
	if knn == nil {
		knn = cluster.KNN(vecs, metas, cluster.KNNOptions{K: s.p.K, Constraints: s.c, Stop: s.stop})
		if knn == nil {
			return false
		}
		if s.cache != nil {
			s.cache.mu.Lock()
			s.cache.knn[key] = knn
			s.cache.mu.Unlock()
		}
	}
	clusters := cluster.ClusterLinks(vecs, metas, knn, cluster.ConstrainedOptions{K: s.p.K, MinSim: s.p.MinSim, Either: s.p.Either, MinSize: s.p.MinSize, Constraints: s.c})
	placed, rest, _ := cluster.SplitBySeeds(clusters, func(k int) (int64, bool) {
		if k < unassigned {
			return 0, false
		}
		return s.cur[pool[k]], s.w.decided[pool[k]]
	})
	changed := false
	if len(placed) > 0 {
		ids := make([]int64, len(pool))
		for k, i := range pool {
			ids[k] = s.w.faces[i].ID
		}
		var found []cluster.Proposal
		for _, pl := range placed {
			found = append(found, cluster.SeedProposals(pl, ids, vecs, metas, func(k int, person int64) bool {
				return slices.Contains(s.w.faces[pool[k]].Rejected, person)
			})...)
		}
		var assigned []cluster.Assigned
		for i, f := range s.w.faces {
			if s.cur[i] != 0 {
				assigned = append(assigned, cluster.Assigned{ID: f.ID, Person: s.cur[i], Meta: s.meta[i], Vec: f.Vec})
			}
		}
		for _, a := range cluster.NewOccupancy(assigned).Accept(found, s.c.DupSim) {
			s.cur[s.w.byID[a.ID]] = a.Person
			changed = true
		}
	}
	for _, g := range rest {
		if len(g) < s.p.MinSize {
			continue
		}
		id := s.next
		s.next++
		for _, k := range g {
			s.cur[pool[k]] = id
		}
		changed = true
	}
	return changed
}

// seedFaces are the seed faces of the run as it stands, by the rule of the run loop (cluster.IsSeed): every face a
// user placed, of any person, and all the faces of small anchored people.
func (s *runState) seedFaces() []int {
	held := map[int64]int{}
	for _, p := range s.cur {
		if p != 0 {
			held[p]++
		}
	}
	var all []int
	for i, p := range s.cur {
		if p != 0 && !s.w.blocked[i] && cluster.IsSeed(s.w.decided[i], s.anchored[p], held[p]) {
			all = append(all, i)
		}
	}
	kept, _ := cluster.CapSeeds(len(all), cluster.MaxSeeds, func(k int) bool { return s.w.decided[all[k]] })
	out := make([]int, len(kept))
	for k, j := range kept {
		out[k] = all[j]
	}
	return out
}

// merge scores the people (and groups) and folds the picked pairs together, the smaller into the larger, or into the
// one a user placed a face in.
func (s *runState) merge(round int) bool {
	p, w := s.p, s.w
	if p.Merge <= 0 {
		return false
	}
	by := map[int64]*cluster.DatedPerson{}
	var order []int64
	for i, f := range w.faces {
		id := s.cur[i]
		if id == 0 || w.people[id].Hidden {
			continue
		}
		dp := by[id]
		if dp == nil {
			dp = &cluster.DatedPerson{Person: cluster.Person{ID: id}}
			by[id] = dp
			order = append(order, id)
		}
		dp.IDs, dp.Vecs, dp.Meta = append(dp.IDs, f.ID), append(dp.Vecs, f.Vec), append(dp.Meta, s.meta[i])
	}
	people := make([]cluster.DatedPerson, 0, len(order))
	for _, id := range order {
		people = append(people, *by[id])
	}
	pairs := cluster.MergeScores(people, cluster.MergeScoreOptions{Constraints: s.c, Candidates: cluster.SimOptions{Floor: min(0.3, p.Merge), Stop: s.stop}})
	if pairs == nil {
		return false
	}
	picked := cluster.PickMerges(pairs, cluster.MergeLimits{MinScore: p.Merge, MaxShared: p.MaxShared, MaxSharedFrac: p.MaxSharedFrac,
		MinFaces: p.MinFaces, Cohesion: p.Cohesion, Margin: p.Margin, Anchored: s.anchored, Max: cluster.NoLimit})
	for _, m := range picked {
		from, into := m.A, m.B
		nf, ni := len(by[from].IDs), len(by[into].IDs)
		switch {
		case s.anchored[from] && !s.anchored[into], !s.anchored[into] && nf > ni, !s.anchored[into] && nf == ni && from < into:
			from, into = into, from
			nf, ni = ni, nf
		}
		for i := range s.cur {
			if s.cur[i] == from {
				s.cur[i] = into
			}
		}
		s.anchored[into] = s.anchored[into] || s.anchored[from]
		s.merges = append(s.merges, Merged{Round: round, From: w.label(from), Into: w.label(into), FromSize: nf, IntoSize: ni, Score: m})
	}
	return len(picked) > 0
}

// outcome says where the dissolved faces ended up.
func (w *World) outcome(cur []int64) (Groups, []PersonOutcome) {
	size := map[int64]int{}
	oldest, newest := map[int64]time.Time{}, map[int64]time.Time{}
	dated := map[int64]int{}
	for i, f := range w.faces {
		d := cur[i]
		if d == 0 {
			continue
		}
		size[d]++
		if f.DateTrusted() {
			dated[d]++
			if o, ok := oldest[d]; !ok || f.Taken.Before(o) {
				oldest[d] = f.Taken
			}
			if f.Taken.After(newest[d]) {
				newest[d] = f.Taken
			}
		}
	}
	dest := func(d int64, faces int) Dest {
		x := Dest{Label: w.label(d), Faces: faces, Total: size[d], Dated: dated[d]}
		if dated[d] > 0 {
			x.Oldest, x.Newest = oldest[d].Format("2006-01"), newest[d].Format("2006-01")
		}
		return x
	}
	g := Groups{Cover: map[string]int{}}
	received := map[int64]int{}
	for i := range w.faces {
		if !w.dissolved[i] {
			continue
		}
		g.Dissolved++
		switch d := cur[i]; {
		case d == 0:
			g.Unassigned++
		case d <= w.maxPerson:
			g.ToExisting++
			received[d]++
		default:
			g.ToNewGroup++
			received[d]++
		}
	}
	if g.Dissolved > 0 {
		g.UnassignedFr = float64(g.Unassigned) / float64(g.Dissolved)
	}
	var sizes []int
	var counts []int
	var persons []Dest
	for d, c := range received {
		counts = append(counts, c)
		g.Destinations++
		if d > w.maxPerson {
			g.NewGroups++
			sizes = append(sizes, size[d])
		} else {
			persons = append(persons, dest(d, c))
		}
	}
	sort.Ints(sizes)
	if len(sizes) > 0 {
		g.GroupSizes = Sizes{sizes[0], sizes[len(sizes)/2], sizes[len(sizes)*9/10], sizes[len(sizes)-1]}
	}
	sort.Sort(sort.Reverse(sort.IntSlice(counts)))
	for _, share := range []int{50, 80, 90, 95} {
		need, run := float64(g.Dissolved)*float64(share)/100, 0.0
		for k, c := range counts {
			if run += float64(c); run >= need {
				g.Cover[strconv.Itoa(share)] = k + 1
				break
			}
		}
		if _, ok := g.Cover[strconv.Itoa(share)]; !ok {
			g.Cover[strconv.Itoa(share)] = 0
		}
	}
	sort.Slice(persons, func(a, b int) bool { return persons[a].Faces > persons[b].Faces })
	g.TopPersons = persons[:min(10, len(persons))]

	var outs []PersonOutcome
	for _, p := range w.DissolvedPeople {
		to := map[int64]int{}
		o := PersonOutcome{Person: p}
		for i, f := range w.faces {
			if f.Person != p || !w.dissolved[i] {
				continue
			}
			o.Faces++
			if cur[i] == 0 {
				o.Unassigned++
			} else {
				to[cur[i]]++
			}
		}
		for d, c := range to {
			o.Destinations = append(o.Destinations, dest(d, c))
		}
		sort.Slice(o.Destinations, func(a, b int) bool {
			if o.Destinations[a].Faces != o.Destinations[b].Faces {
				return o.Destinations[a].Faces > o.Destinations[b].Faces
			}
			return o.Destinations[a].Label < o.Destinations[b].Label
		})
		o.Destinations = o.Destinations[:min(15, len(o.Destinations))]
		outs = append(outs, o)
	}
	sort.SliceStable(outs, func(a, b int) bool { return outs[a].Faces > outs[b].Faces })
	return g, outs
}

func parallel(n int, stop func() bool, f func(i int)) {
	var wg sync.WaitGroup
	var mu sync.Mutex
	next := 0
	for k := 0; k < workers(); k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				i := next
				next++
				mu.Unlock()
				if i >= n || (stop != nil && stop()) {
					return
				}
				f(i)
			}
		}()
	}
	wg.Wait()
}

func workers() int { return runtime.GOMAXPROCS(0) }
