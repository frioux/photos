package cluster

import (
	"math"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// The constrained rules use two things the plain rules ignore. Same photo: two faces in one photo are different
// people, unless their cosine reaches DupSim, in which case it is the same face twice (a mirror, a photo of a photo,
// one face found twice). Same time: siblings look alike at the same age but are never the same age on the same day,
// so evidence that a face is a person comes from that person's faces dated within Window of the photo.
// Everything works with all, some or no faces dated. With a zero Window and a zero DupSim they are the plain rules.

// The defaults of the run loop and faces-sim, defined once. They were measured on the real library (75,791 faces, a
// blob of 27,237 faces of several children and adults), with held-out photos: the same-photo rule with a DupSim of
// 0.6 and a window of 365 days cut mix-ups in one photo from 12% of pairs to about 0.45%, and clustering with K 30
// and MinSim 0.5 brought the dissolved blob back as about 20 groups covering 90% of its faces (K 10 needed 270).
const (
	DefaultWindow        = 365 * 24 * time.Hour
	DefaultDupSim        = 0.6
	DefaultClusterK      = 30
	DefaultClusterMinSim = 0.5
)

// The defaults of the automatic merge: how many faces of each person must take part, how many photos two people may
// share (and at most what fraction of the smaller one's photos), how far the best match must lead the runner-up for
// a person nobody has placed a face in, and how many merges one pass makes.
const (
	DefaultMergeMinFaces   = 5
	DefaultMergeMaxShared  = 2
	DefaultMergeSharedFrac = 0.1
	DefaultMergeMargin     = 0.05
	DefaultMergesPerPass   = 25
)

// Meta is what the constrained rules know of a face besides its embedding.
type Meta struct {
	Photo int64     // the face's photo; 0 when not known (the face is then taken to be alone in its photo)
	Taken time.Time // when the photo was taken, only when that is trusted; the zero time when unknown
}

// Dated says whether the face's date is known.
func (m Meta) Dated() bool { return !m.Taken.IsZero() }

// Constraints are the two rules' parameters.
type Constraints struct {
	// Window: faces are compared only with faces dated within this long of them (0: no date rule).
	Window time.Duration
	// DupSim: two faces of one photo whose cosine is under this are different people (0: no same-photo rule).
	DupSim float32
	// NoUndated: an undated face takes no part where a date matters. In clustering it links to nothing; in
	// assignment a dated face does not see undated faces; in merge scores undated faces are left out. Without
	// it an undated face is taken to be within the window of every face.
	NoUndated bool
}

const undated = math.MinInt64

// stampOf is the face's date in seconds, or undated.
func stampOf(m Meta) int64 {
	if !m.Dated() {
		return undated
	}
	return m.Taken.Unix()
}

func stampsOf(meta []Meta) []int64 {
	out := make([]int64, len(meta))
	for i, m := range meta {
		out[i] = stampOf(m)
	}
	return out
}

// usable says whether a face with this date may take part where a date matters.
func (c Constraints) usable(stamp int64) bool {
	return c.Window <= 0 || !c.NoUndated || stamp != undated
}

// near says whether two faces with these dates may be compared.
func (c Constraints) near(a, b int64) bool {
	if c.Window <= 0 {
		return true
	}
	switch {
	case a == undated && b == undated:
		return true
	case a == undated || b == undated:
		return !c.NoUndated
	}
	d := a - b
	if d < 0 {
		d = -d
	}
	return d <= int64(c.Window/time.Second)
}

// parallelFor runs f(0..n-1) over workers goroutines; it stops starting items once stop returns true.
func parallelFor(workers, n int, stop func() bool, f func(i int)) {
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1) - 1)
				if i >= n || (stop != nil && stop()) {
					return
				}
				f(i)
			}
		}()
	}
	wg.Wait()
}

// ---- clustering ----

// KNNOptions are the parameters of the nearest-neighbour search.
type KNNOptions struct {
	K int // neighbours per face (default 10)
	// Window and NoUndated of Constraints: the neighbours of a dated face are those dated within Window of it and,
	// unless NoUndated, undated ones; an undated face searches everything (or nothing, with NoUndated).
	Constraints
	Workers int         // default GOMAXPROCS
	Stop    func() bool // when it returns true the search gives up and returns nil
}

// KNN finds each face's K nearest faces (best first, ties to the lower index), spread over the cores. meta may be
// nil when no date matters. The result does not depend on DupSim, so one search serves every DupSim, MinSim and
// MinSize that ClusterLinks is given.
func KNN(vecs [][]float32, meta []Meta, o KNNOptions) [][]Neighbor {
	if o.K == 0 {
		o.K = 10
	}
	n := len(vecs)
	var stamps []int64
	if meta != nil && o.Window > 0 {
		stamps = stampsOf(meta)
	}
	out := make([][]Neighbor, n)
	// A block of rows is compared with every face before the next block, so that each face is read from memory once
	// per block, not once per row: the search is bound by memory, not by arithmetic.
	const block = 16
	parallelFor(o.Workers, (n+block-1)/block, o.Stop, func(b int) {
		lo, hi := b*block, min((b+1)*block, n)
		for i := lo; i < hi; i++ {
			out[i] = make([]Neighbor, 0, o.K+1)
		}
		for j, v := range vecs {
			for i := lo; i < hi; i++ {
				if i == j {
					continue
				}
				if stamps != nil && (!o.usable(stamps[i]) || !o.usable(stamps[j]) || !o.near(stamps[i], stamps[j])) {
					continue
				}
				s := dot(vecs[i], v)
				top := out[i]
				if len(top) == o.K && s <= top[o.K-1].Sim {
					continue
				}
				top = append(top, Neighbor{j, s})
				for x := len(top) - 1; x > 0 && top[x].Sim > top[x-1].Sim; x-- {
					top[x], top[x-1] = top[x-1], top[x]
				}
				if len(top) > o.K {
					top = top[:o.K]
				}
				out[i] = top
			}
		}
	})
	if o.Stop != nil && o.Stop() {
		return nil
	}
	return out
}

// ConstrainedOptions are the parameters of ClusterConstrained.
type ConstrainedOptions struct {
	K       int     // neighbours considered per face (default 10)
	MinSim  float32 // smallest cosine of a link (default 0.4, which is MaxDist 0.6 of Cluster)
	Either  bool    // link when either face is among the other's K nearest (default: each must be)
	MinSize int     // smallest cluster kept (default 5)
	Constraints
	Workers int
	Stop    func() bool
}

// ClusterConstrained is Cluster with the two rules: neighbours are searched within Window, links are applied
// strongest first, and a link is refused when joining the two components would put two faces of one photo
// together whose cosine is under DupSim. Members are in ascending order and clusters are ordered by their first
// member. It returns nil when Stop says so.
func ClusterConstrained(vecs [][]float32, meta []Meta, o ConstrainedOptions) [][]int {
	knn := KNN(vecs, meta, KNNOptions{K: o.K, Constraints: o.Constraints, Workers: o.Workers, Stop: o.Stop})
	if knn == nil {
		return nil
	}
	return ClusterLinks(vecs, meta, knn, o)
}

// ClusterLinks is the second half of ClusterConstrained over neighbour lists from KNN made with the same K, Window
// and NoUndated. It is cheap, so a caller can try many MinSim, DupSim and MinSize on one search.
func ClusterLinks(vecs [][]float32, meta []Meta, knn [][]Neighbor, o ConstrainedOptions) [][]int {
	if o.MinSim == 0 {
		o.MinSim = 0.4
	}
	if o.MinSize == 0 {
		o.MinSize = 5
	}
	n := len(vecs)
	has := func(i, j int) bool {
		for _, x := range knn[i] {
			if x.Index == j {
				return true
			}
		}
		return false
	}
	type link struct {
		a, b int
		sim  float32
	}
	var links []link
	for i := 0; i < n; i++ {
		for _, x := range knn[i] {
			if x.Sim < o.MinSim {
				break // best first
			}
			j := x.Index
			if o.Either {
				if j < i && has(j, i) {
					continue // j emitted it
				}
			} else if j < i || !has(j, i) {
				continue
			}
			links = append(links, link{min(i, j), max(i, j), x.Sim})
		}
	}
	sort.Slice(links, func(x, y int) bool {
		a, b := links[x], links[y]
		if a.sim != b.sim {
			return a.sim > b.sim
		}
		if a.a != b.a {
			return a.a < b.a
		}
		return a.b < b.b
	})

	parent := make([]int, n)
	for i := range parent {
		parent[i] = i
	}
	find := func(x int) int {
		for parent[x] != x {
			parent[x] = parent[parent[x]]
			x = parent[x]
		}
		return x
	}
	// photos[root] maps each photo in the component to its faces there; nil for a singleton, made when needed.
	photos := make([]*photoFaces, n)
	get := func(r int) *photoFaces {
		if photos[r] == nil {
			photos[r] = &photoFaces{size: 1, at: map[int64][]int{}}
			if meta != nil && meta[r].Photo != 0 {
				photos[r].at[meta[r].Photo] = []int{r}
			}
		}
		return photos[r]
	}
	for _, l := range links {
		ri, rj := find(l.a), find(l.b)
		if ri == rj {
			continue
		}
		root, other := min(ri, rj), max(ri, rj)
		if o.DupSim > 0 && meta != nil {
			pr, po := get(root), get(other)
			small, large := po, pr
			if pr.size < po.size {
				small, large = pr, po
			}
			if small.clashes(large, vecs, o.DupSim) {
				continue
			}
			large.absorb(small)
			photos[root], photos[other] = large, nil
		}
		parent[other] = root
	}
	groups := map[int][]int{}
	for i := 0; i < n; i++ {
		r := find(i)
		groups[r] = append(groups[r], i)
	}
	var out [][]int
	for _, g := range groups {
		if len(g) >= o.MinSize {
			out = append(out, g)
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a][0] < out[b][0] })
	return out
}

// photoFaces is a component's faces by photo.
type photoFaces struct {
	size int
	at   map[int64][]int
}

// clashes says whether a photo of p also has faces in q and some pair of them is under dupSim.
func (p *photoFaces) clashes(q *photoFaces, vecs [][]float32, dupSim float32) bool {
	for ph, fs := range p.at {
		for _, x := range fs {
			for _, y := range q.at[ph] {
				if dot(vecs[x], vecs[y]) < dupSim {
					return true
				}
			}
		}
	}
	return false
}

func (p *photoFaces) absorb(q *photoFaces) {
	for ph, fs := range q.at {
		p.at[ph] = append(p.at[ph], fs...)
	}
	p.size += q.size
}

// ---- assignment ----

// Occupancy is which faces each person has in each photo, which assignment needs to refuse a person who already
// has a different face in the query's photo. Not safe for concurrent writes; reads (Conflict) may run together
// when nobody writes.
type Occupancy struct {
	at map[[2]int64][]occupant
}

type occupant struct {
	id  int64
	vec []float32
}

// NewOccupancy records the faces of assigned (those with a photo).
func NewOccupancy(assigned []Assigned) *Occupancy {
	o := &Occupancy{at: map[[2]int64][]occupant{}}
	for _, a := range assigned {
		o.Add(a.Meta.Photo, a.Person, a.ID, a.Vec)
	}
	return o
}

// Add records that the face is in person. Faces with no known photo (0) are not recorded.
func (o *Occupancy) Add(photo, person, id int64, vec []float32) {
	if photo == 0 {
		return
	}
	k := [2]int64{photo, person}
	o.at[k] = append(o.at[k], occupant{id, vec})
}

// Conflict says whether person already has a face in the photo, other than self (a face ID, 0 for none), whose
// cosine to vec is under dupSim: the face cannot be the same person. A face almost identical to one already
// there (dupSim or more) is the same face twice and is no conflict.
func (o *Occupancy) Conflict(photo, person, self int64, vec []float32, dupSim float32) bool {
	if photo == 0 || dupSim <= 0 {
		return false
	}
	for _, x := range o.at[[2]int64{photo, person}] {
		if x.id != self && dot(vec, x.vec) < dupSim {
			return true
		}
	}
	return false
}

// Proposal is a face's proposed person, for Accept.
type Proposal struct {
	ID     int64
	Meta   Meta
	Vec    []float32
	Person int64
	Sim    float32
}

// Accept applies proposals best first (ties by face ID) and returns those that stand, in that order: each is
// checked against the faces the person has in the photo now, those already there and those accepted just before,
// so several unassigned faces of one photo that want the same person do not all get it unless they are the same
// face. The accepted faces are added to the occupancy.
func (o *Occupancy) Accept(props []Proposal, dupSim float32) []Proposal {
	sorted := append([]Proposal(nil), props...)
	sort.Slice(sorted, func(a, b int) bool {
		if sorted[a].Sim != sorted[b].Sim {
			return sorted[a].Sim > sorted[b].Sim
		}
		return sorted[a].ID < sorted[b].ID
	})
	var out []Proposal
	for _, p := range sorted {
		if o.Conflict(p.Meta.Photo, p.Person, p.ID, p.Vec, dupSim) {
			continue
		}
		o.Add(p.Meta.Photo, p.Person, p.ID, p.Vec)
		out = append(out, p)
	}
	return out
}

// gate limits which assigned faces a query may see.
type gate struct {
	c     Constraints
	stamp int64 // the query's date
}

// sees says whether the query may look at an assigned face with this date: within the window, and not an undated
// face for a dated query when NoUndated is set.
func (g *gate) sees(stamp int64) bool { return g.c.near(g.stamp, stamp) }

// MatchConstrained is Match with the two rules. The neighbours of a dated face are the assigned faces dated within
// c.Window of it (and, unless c.NoUndated, the undated ones); an undated face sees all. A person who has a face in
// the query's photo (per occ, which may be nil) whose cosine to the query is under c.DupSim is never proposed. The
// query's own face is skipped by o.Self. Safe for concurrent use while occ is not written.
func (m *Matcher) MatchConstrained(q []float32, qm Meta, current int64, o AssignOptions, c Constraints, occ *Occupancy) (person int64, sim float32, ok bool) {
	person, sim, ok = m.match(q, current, o, &gate{c, stampOf(qm)})
	if ok && occ != nil && occ.Conflict(qm.Photo, person, o.Self, q, c.DupSim) {
		return 0, 0, false
	}
	return person, sim, ok
}

// ---- merge scores ----

// DatedPerson is a Person whose faces have a photo and a date.
type DatedPerson struct {
	Person
	Meta []Meta // parallel to IDs
}

// MergeScoreOptions tune MergeScores. Zero values are the defaults.
type MergeScoreOptions struct {
	Constraints
	// Candidates choose the pairs worth scoring: Similarities, on all faces without the rules (its Sample, Floor
	// and so on).
	Candidates SimOptions
	// Pairs, when not nil, are the candidate pairs already found by Similarities on the same people; Candidates
	// is then not run, and only the pairs of Pairs are scored.
	Pairs  []PairScore
	Sample int // faces per person in the constrained score (default 96), a deterministic spread
	Best   int // best this-many cosines averaged (default 3)
}

// MergeScore is how alike two people are when only faces within the window are compared. Faces of one photo are
// compared too (they are different people there), which is the shared-photo count's business; only a person's
// cohesion leaves out faces of one photo.
// A < B.
type MergeScore struct {
	A, B  int64
	Score float32 // the lower of FromA and FromB
	// FromA is the mean, over the faces of A that have a counterpart in B (a face of B dated within the window),
	// of the mean of that face's best 3 cosines to its counterparts; FromB is the same from B to A.
	FromA, FromB float32
	// UsedA and UsedB are the faces that took part; LeftA and LeftB those left out for having no counterpart.
	UsedA, UsedB int
	LeftA, LeftB int
	// Shared is the number of photos both have a face in, with some pair of them under DupSim (different people,
	// so one of the two is wrong). PhotosA and PhotosB are the photos each has (with a known photo).
	Shared, PhotosA, PhotosB int
	// CohesionA and CohesionB are each person's own score: the mean of every face's best 3 cosines to the person's
	// other faces within the window, leaving out faces of the same photo; CohesionFacesA and B are the faces that
	// had such a counterpart. Cross is expected to be near these for one person.
	CohesionA, CohesionB           float32
	CohesionFacesA, CohesionFacesB int
}

type preparedPerson struct {
	id       int64
	vecs     [][]float32 // the sample
	stamps   []int64
	photos   []int64
	all      DatedPerson
	byPhoto  map[int64][]int // photo -> faces (indexes into all), every face
	cohesion float32
	cohN     int
}

// MergeScores scores the pairs of people that look alike (those Similarities finds on the plain rule) under the
// two rules, best first (ties by ids). People with fewer than 3 faces are left out, as in Similarities.
func MergeScores(people []DatedPerson, o MergeScoreOptions) []MergeScore {
	if o.Sample == 0 {
		o.Sample = 96
	}
	if o.Best == 0 {
		o.Best = 3
	}
	plain := make([]Person, len(people))
	byID := make(map[int64]*DatedPerson, len(people))
	for i := range people {
		plain[i] = people[i].Person
		byID[people[i].ID] = &people[i]
	}
	cand := o.Pairs
	if cand == nil {
		cand = Similarities(plain, o.Candidates)
	}
	if cand == nil {
		return nil
	}
	workers, stop := o.Candidates.Workers, o.Candidates.Stop
	prep := map[int64]*preparedPerson{}
	var mu sync.Mutex
	need := map[int64]bool{}
	for _, c := range cand {
		need[c.A], need[c.B] = true, true
	}
	ids := make([]int64, 0, len(need))
	for id := range need {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(a, b int) bool { return ids[a] < ids[b] })
	parallelFor(workers, len(ids), stop, func(i int) {
		pp := o.prepare(*byID[ids[i]])
		mu.Lock()
		prep[ids[i]] = pp
		mu.Unlock()
	})
	if stop != nil && stop() {
		return nil
	}
	out := make([]MergeScore, len(cand))
	parallelFor(workers, len(cand), stop, func(i int) {
		out[i] = o.score(prep[cand[i].A], prep[cand[i].B])
	})
	if stop != nil && stop() {
		return nil
	}
	sort.Slice(out, func(a, b int) bool {
		x, y := out[a], out[b]
		if x.Score != y.Score {
			return x.Score > y.Score
		}
		if x.A != y.A {
			return x.A < y.A
		}
		return x.B < y.B
	})
	return out
}

func (o *MergeScoreOptions) prepare(p DatedPerson) *preparedPerson {
	order := make([]int, len(p.IDs))
	for i := range order {
		order[i] = i
	}
	sort.Slice(order, func(a, b int) bool { return mix64(uint64(p.IDs[order[a]])) < mix64(uint64(p.IDs[order[b]])) })
	k := min(o.Sample, len(order))
	pp := &preparedPerson{id: p.ID, all: p, byPhoto: map[int64][]int{}}
	for i := range p.IDs {
		if ph := p.Meta[i].Photo; ph != 0 {
			pp.byPhoto[ph] = append(pp.byPhoto[ph], i)
		}
	}
	for _, x := range order[:k] {
		pp.vecs = append(pp.vecs, p.Vecs[x])
		pp.stamps = append(pp.stamps, stampOf(p.Meta[x]))
		pp.photos = append(pp.photos, p.Meta[x].Photo)
	}
	// Cohesion: against the person's own sample, leaving out the face itself and faces of its photo.
	var total float32
	for i := range pp.vecs {
		m, n := o.bestMean(pp.vecs[i], pp.stamps[i], pp.photos[i], pp.vecs, pp.stamps, pp.photos, i)
		if n > 0 {
			total += m
			pp.cohN++
		}
	}
	if pp.cohN > 0 {
		pp.cohesion = total / float32(pp.cohN)
	}
	return pp
}

// bestMean is the mean of the best o.Best cosines of v to the faces of tv that are within the window of its date,
// not of its photo and not index skip; n is how many such faces there are (0: the mean means nothing).
func (o *MergeScoreOptions) bestMean(v []float32, stamp, photo int64, tv [][]float32, tstamps, tphotos []int64, skip int) (mean float32, n int) {
	if !o.usable(stamp) {
		return 0, 0
	}
	var top [8]float32
	best := min(o.Best, len(top))
	for i := 0; i < best; i++ {
		top[i] = -2
	}
	for j, t := range tv {
		if j == skip || !o.usable(tstamps[j]) || !o.near(stamp, tstamps[j]) || (photo != 0 && tphotos[j] == photo) {
			continue
		}
		n++
		d := dot(v, t)
		if d > top[best-1] {
			x := best - 1
			for x > 0 && top[x-1] < d {
				top[x] = top[x-1]
				x--
			}
			top[x] = d
		}
	}
	if n == 0 {
		return 0, 0
	}
	k := min(best, n)
	var s float32
	for i := 0; i < k; i++ {
		s += top[i]
	}
	return s / float32(k), n
}

// direction is the mean over the faces of s that have a counterpart in t, with how many did and did not. Faces of
// one photo are compared here (photo 0 turns that skip off), unlike in Cohesion: that is the shared-photo count's
// business, and a person's face is never its own counterpart.
func (o *MergeScoreOptions) direction(s, t *preparedPerson) (mean float32, used, left int) {
	var total float32
	for i := range s.vecs {
		m, n := o.bestMean(s.vecs[i], s.stamps[i], 0, t.vecs, t.stamps, t.photos, -1)
		if n == 0 {
			left++
			continue
		}
		total += m
		used++
	}
	if used > 0 {
		mean = total / float32(used)
	}
	return mean, used, left
}

func (o *MergeScoreOptions) score(a, b *preparedPerson) MergeScore {
	r := MergeScore{A: a.id, B: b.id, CohesionA: a.cohesion, CohesionB: b.cohesion, CohesionFacesA: a.cohN, CohesionFacesB: b.cohN,
		PhotosA: len(a.byPhoto), PhotosB: len(b.byPhoto)}
	r.FromA, r.UsedA, r.LeftA = o.direction(a, b)
	r.FromB, r.UsedB, r.LeftB = o.direction(b, a)
	r.Score = min(r.FromA, r.FromB)
	if r.UsedA == 0 || r.UsedB == 0 {
		r.Score = 0
	}
	// Photos both are in, where some pair is of different people.
	small, large := a, b
	if len(b.byPhoto) < len(a.byPhoto) {
		small, large = b, a
	}
	for ph, xs := range small.byPhoto {
		ys := large.byPhoto[ph]
		if len(ys) == 0 {
			continue
		}
		if o.DupSim <= 0 {
			r.Shared++
			continue
		}
	pairs:
		for _, x := range xs {
			for _, y := range ys {
				if dot(small.all.Vecs[x], large.all.Vecs[y]) < o.DupSim {
					r.Shared++
					break pairs
				}
			}
		}
	}
	return r
}

// NoLimit says, for a MergeLimits field that is a maximum, that there is none. Zero is a limit: no shared photo
// allowed, no merge made.
const NoLimit = -1

// MergeLimits say which scored pairs are merged. MaxShared, MaxSharedFrac and Max are limits, so a zero is a limit
// of none; say NoLimit for no limit. For the other fields zero means the test is off.
type MergeLimits struct {
	MinScore      float32 // the pair's Score must reach this
	MaxShared     int     // at most this many shared photos (or NoLimit)
	MaxSharedFrac float32 // Shared at most this fraction of the photos of the side with fewer (or NoLimit)
	MinFaces      int     // each side has at least this many faces that took part
	// Cohesion: Score must be at least this fraction of the higher of the two cohesions (a side with no
	// cohesion is ignored).
	Cohesion float32
	// Margin: for each side not in Anchored, no other pair of that person scores within Margin of this one.
	Margin float32
	// Anchored people (a user placed a face or named them) are exempt from the margin test, and a pair of two
	// of them is never merged (the Worker never merges two named people).
	Anchored map[int64]bool
	Refused  func(a, b int64) bool // pairs the caller will not merge (may be nil)
	Max      int                   // at most this many merges (or NoLimit)
}

// PickMerges picks the merges: pairs that pass every limit, best first, each person once per call.
func PickMerges(pairs []MergeScore, l MergeLimits) []MergeScore {
	sorted := append([]MergeScore(nil), pairs...)
	sort.SliceStable(sorted, func(a, b int) bool { return sorted[a].Score > sorted[b].Score })
	best := map[int64][]float32{} // each person's scores, best first
	for _, p := range sorted {
		best[p.A] = append(best[p.A], p.Score)
		best[p.B] = append(best[p.B], p.Score)
	}
	// runnerUp is the best score of person other than this pair's own (the first equal score is the pair).
	runnerUp := func(person int64, score float32) float32 {
		seen := false
		for _, s := range best[person] {
			if !seen && s == score {
				seen = true
				continue
			}
			return s
		}
		return 0
	}
	used := map[int64]bool{}
	var out []MergeScore
	for _, p := range sorted {
		if l.Max >= 0 && len(out) >= l.Max {
			break
		}
		switch {
		case p.Score <= 0 || p.Score < l.MinScore,
			l.MaxShared >= 0 && p.Shared > l.MaxShared,
			l.MaxSharedFrac >= 0 && p.Shared > 0 && float32(p.Shared) > l.MaxSharedFrac*float32(min(p.PhotosA, p.PhotosB)),
			l.MinFaces > 0 && (p.UsedA < l.MinFaces || p.UsedB < l.MinFaces),
			l.Anchored[p.A] && l.Anchored[p.B],
			l.Refused != nil && l.Refused(p.A, p.B),
			used[p.A] || used[p.B]:
			continue
		}
		if l.Cohesion > 0 {
			var coh float32
			if p.CohesionFacesA > 0 {
				coh = p.CohesionA
			}
			if p.CohesionFacesB > 0 {
				coh = max(coh, p.CohesionB)
			}
			if coh > 0 && p.Score < l.Cohesion*coh {
				continue
			}
		}
		if l.Margin > 0 && ((!l.Anchored[p.A] && runnerUp(p.A, p.Score) > p.Score-l.Margin) || (!l.Anchored[p.B] && runnerUp(p.B, p.Score) > p.Score-l.Margin)) {
			continue
		}
		used[p.A], used[p.B] = true, true
		out = append(out, p)
	}
	return out
}

// ---- seed people ----

// The seed rule, shared by the run loop and faces-sim. Two kinds of face are seeds:
//  1. every face a user placed by hand, of any person whatever its size: the strongest statement there is, and it stays
//     one when the person has grown by ordinary assignment far past SeedMaxFaces;
//  2. all the faces of a person the owner made certain of (named, or with a face a user placed) who holds fewer than
//     SeedMaxFaces faces: after a rebuild it is one face or a few (its cover or core faces), and the faces of it
//     that are unassigned again are found by clustering them together with the seed faces.
//
// A cluster needs SeedMinCluster faces in all (seeds and unassigned together) to be trusted with that. At most
// MaxSeeds seed faces join a pool, so that seeds never dominate a window.
const (
	SeedMaxFaces   = 20
	SeedMinCluster = 5
	MaxSeeds       = 3000
)

// IsSeed says whether a face that belongs to a person is a seed face: byUser says a user placed it, sure that the
// person is named or has a face a user placed, held how many faces the person holds.
func IsSeed(byUser, sure bool, held int) bool {
	return byUser || (sure && held < SeedMaxFaces)
}

// CapSeeds keeps at most limit of n seed faces, given in a fixed order, and returns the indexes kept. The faces
// that are not user placed (few: each person holds under SeedMaxFaces) are all kept first; the user-placed ones are
// thinned to evenly spaced ones, deterministically, to fill what is left. If the others alone exceed limit, they are
// thinned the same way. capped is true when any were left out.
func CapSeeds(n, limit int, byUser func(i int) bool) (kept []int, capped bool) {
	var users []int
	for i := 0; i < n; i++ {
		if byUser(i) {
			users = append(users, i)
		} else {
			kept = append(kept, i)
		}
	}
	if len(kept) > limit {
		capped = true
		thin := make([]int, 0, limit)
		for k := 0; k < limit; k++ {
			thin = append(thin, kept[k*len(kept)/limit])
		}
		kept = thin
	} else if room := limit - len(kept); len(users) > room {
		capped = true
		for k := 0; k < room; k++ {
			kept = append(kept, users[k*len(users)/room])
		}
	} else {
		kept = append(kept, users...)
	}
	sort.Ints(kept)
	return kept, capped
}

// SeedPlacement is a cluster whose seed faces decide one person: its unassigned members go to that person.
type SeedPlacement struct {
	Person  int64
	Seeds   []int // indexes of its seed faces
	Members []int // indexes of its unassigned faces
}

// SplitBySeeds sorts the clusters of ClusterConstrained over a pool of unassigned faces and seed faces. seedOf gives
// the person of a seed face (0 for an unassigned one) and whether a user placed it. A cluster is a placement when
// its seed faces decide one person (and it has at least SeedMinCluster faces): the user-placed seed faces in it
// all belong to that person, whatever guessed seed faces of others are in it (a user's word beats a guess); or,
// with no user-placed seed face in it, all its guessed seed faces do. Seeds that do not agree (user-placed faces
// of two people, or with none, guessed seeds of two) mean nobody is guessed. A cluster with such seeds, or none,
// gives its unassigned faces back in rest, in the order of clusters, where the caller makes a new group of them
// (if enough). disagree counts the clusters with disagreeing seeds.
func SplitBySeeds(clusters [][]int, seedOf func(i int) (person int64, byUser bool)) (placed []SeedPlacement, rest [][]int, disagree int) {
	for _, g := range clusters {
		var members, seeds []int
		users, guessed := map[int64]bool{}, map[int64]bool{}
		for _, ix := range g {
			p, byUser := seedOf(ix)
			switch {
			case p == 0:
				members = append(members, ix)
			case byUser:
				seeds = append(seeds, ix)
				users[p] = true
			default:
				seeds = append(seeds, ix)
				guessed[p] = true
			}
		}
		owners := guessed
		if len(users) > 0 {
			owners = users
		}
		switch {
		case len(owners) == 1:
			var person int64
			for p := range owners {
				person = p
			}
			if len(g) >= SeedMinCluster && len(members) > 0 {
				var mine []int
				for _, ix := range seeds {
					if p, _ := seedOf(ix); p == person {
						mine = append(mine, ix)
					}
				}
				placed = append(placed, SeedPlacement{Person: person, Seeds: mine, Members: members})
			}
		case len(owners) > 1:
			disagree++
			fallthrough
		default:
			rest = append(rest, members)
		}
	}
	return placed, rest, disagree
}

// SeedProposals are the proposals of a placement: each unassigned member to the person, scored by its best cosine
// to a seed face of the cluster, which is what ties it to the person. Members the person was rejected from (as
// rejected says) are left out. vecs and meta are those of the pool the cluster indexes.
func SeedProposals(pl SeedPlacement, ids []int64, vecs [][]float32, meta []Meta, rejected func(i int, person int64) bool) []Proposal {
	var out []Proposal
	for _, ix := range pl.Members {
		if rejected(ix, pl.Person) {
			continue
		}
		best := float32(-1)
		for _, sx := range pl.Seeds {
			best = max(best, dot(vecs[ix], vecs[sx]))
		}
		out = append(out, Proposal{ID: ids[ix], Meta: meta[ix], Vec: vecs[ix], Person: pl.Person, Sim: best})
	}
	return out
}
