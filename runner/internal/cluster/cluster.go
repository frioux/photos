// Package cluster is brute-force cosine search, nearest-neighbour person
// assignment and clustering of unassigned faces. Everything is a pure,
// deterministic function over L2-normalised embeddings: ties break toward the
// lower index.
package cluster

import (
	"sort"
)

// Dot is the cosine similarity of two L2-normalised vectors.
func Dot(a, b []float32) float32 { return dot(a, b) }

// Neighbor is a corpus index and its similarity to the query.
type Neighbor struct {
	Index int     `json:"index"`
	Sim   float32 `json:"sim"`
}

// Nearest returns the k corpus entries most similar to q, best first, skipping
// those for which skip returns true (skip may be nil).
func Nearest(q []float32, corpus [][]float32, k int, skip func(i int) bool) []Neighbor {
	if k <= 0 {
		return nil
	}
	out := make([]Neighbor, 0, k+1)
	for i, v := range corpus {
		if skip != nil && skip(i) {
			continue
		}
		s := Dot(q, v)
		if len(out) == k && s <= out[k-1].Sim {
			continue // equal similarity keeps the earlier index
		}
		out = append(out, Neighbor{i, s})
		// Insert in order: later indices lose ties, so stop at the first
		// strictly smaller similarity.
		for j := len(out) - 1; j > 0 && out[j].Sim > out[j-1].Sim; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
		if len(out) > k {
			out = out[:k]
		}
	}
	return out
}

// Assigned is a face whose person is known.
type Assigned struct {
	ID     int64 // the face; see AssignOptions.Self
	Vec    []float32
	Person int64
	// Anchor marks a face that may vote for a move to an existing person: a face
	// a user placed, or any face of a person a user has placed a face in (such a
	// person is certainly one the user cares about, whether or not it has a name).
	// Faces of groups nobody has touched are provisional and are not anchors.
	Anchor bool
	// Confirmed marks a face a user placed in its person (not an automatic guess).
	Confirmed bool
	// Meta is the face's photo and date, read only by the constrained rules (MatchConstrained, NewOccupancy).
	Meta Meta
}

// AssignOptions are the assignment rule's parameters.
type AssignOptions struct {
	K      int     // neighbours that must agree (default 5)
	MinSim float32 // best similarity must reach this (default 0.5)
	// Rejected people are never proposed for this face.
	Rejected map[int64]bool
	// Self, when not zero, is the ID of the face being matched, which is left
	// out of its own neighbours (it may be in the assigned list).
	Self int64
}

// Assign proposes a person for a face: the K nearest assigned faces, leaving
// out those of rejected people, must all belong to one person and the nearest
// must be at least MinSim similar. With fewer than K assigned faces in the
// library the rule applies to those there are. ok is false when there is no
// proposal. Matching faces rather than a per-person centroid lets one person
// span ages.
func Assign(q []float32, assigned []Assigned, o AssignOptions) (person int64, sim float32, ok bool) {
	return NewIndex(assigned).Assign(q, o)
}

// Index is a corpus of assigned faces prepared for many queries.
type Index struct {
	assigned []Assigned
	corpus   [][]float32
	stamps   []int64 // the dates of assigned, for the constrained rules
}

// NewIndex prepares assigned for Assign queries.
func NewIndex(assigned []Assigned) *Index {
	corpus := make([][]float32, len(assigned))
	stamps := make([]int64, len(assigned))
	for i, a := range assigned {
		corpus[i] = a.Vec
		stamps[i] = stampOf(a.Meta)
	}
	return &Index{assigned, corpus, stamps}
}

// Assign is the package-level Assign against the prepared corpus; it is safe
// for concurrent use.
func (x *Index) Assign(q []float32, o AssignOptions) (person int64, sim float32, ok bool) {
	return x.assign(q, o, nil)
}

// assign is Assign, with the assigned faces the gate allows when it is not nil.
func (x *Index) assign(q []float32, o AssignOptions, g *gate) (person int64, sim float32, ok bool) {
	assigned, corpus := x.assigned, x.corpus
	if o.K == 0 {
		o.K = 5
	}
	if o.MinSim == 0 {
		o.MinSim = 0.5
	}
	nn := Nearest(q, corpus, o.K, func(i int) bool {
		return o.Rejected[assigned[i].Person] || (o.Self != 0 && assigned[i].ID == o.Self) ||
			(g != nil && !g.sees(x.stamps[i]))
	})
	if len(nn) == 0 || nn[0].Sim < o.MinSim {
		return 0, 0, false
	}
	person = assigned[nn[0].Index].Person
	for _, n := range nn[1:] {
		if assigned[n.Index].Person != person {
			return 0, 0, false
		}
	}
	return person, nn[0].Sim, true
}

// confirmedMargin is how much better the nearest confirmed face of another person must
// match than the nearest of the face's own person for the face to move, or to stay.
const confirmedMargin = 0.05

// Matcher decides moves for faces that may already sit in a group. Voting is in
// three tiers. The first rests a face's place on what users said; the others let a
// fragment of a known person be absorbed, where a face's own group-mates would
// otherwise be its nearest neighbours and keep it where it is.
//
//  1. Only for a face whose person has a confirmed face (see Assigned.Confirmed): over
//     confirmed faces alone, the best match among other people must reach the
//     threshold and beat the best match in the face's own person by 0.05, and the
//     face goes there; or the own person must reach the threshold and beat the best
//     other by 0.05, and the face stays, with no later tier consulted. Otherwise
//     the next tiers decide. Without it, wrongly placed automatic faces of a sibling
//     would vouch for each other in tier 2.
//  2. The 5 nearest anchors (see Assigned.Anchor) must agree on one person and
//     the nearest must reach the threshold: the face goes to that person.
//  3. Only for a face that sits in no anchored person (unassigned, or in a
//     provisional group), the plain rule over every assigned face, which is how an
//     unnamed group gains faces.
//
// A face that sits in an anchored person moves only by tier 1 or 2, and only to a
// different anchored person: provisional groups never pull a face out of a person
// a user cares about.
type Matcher struct {
	all, anchors *Index
	anchored     map[int64]bool
	confirmed    []Assigned
	hasConfirmed map[int64]bool
}

// NewMatcher prepares assigned for Match queries.
func NewMatcher(assigned []Assigned) *Matcher {
	m := &Matcher{all: NewIndex(assigned), anchored: map[int64]bool{}, hasConfirmed: map[int64]bool{}}
	var anchors []Assigned
	for _, a := range assigned {
		if a.Anchor {
			anchors = append(anchors, a)
			m.anchored[a.Person] = true
		}
		if a.Confirmed {
			m.confirmed = append(m.confirmed, a)
			m.hasConfirmed[a.Person] = true
		}
	}
	m.anchors = NewIndex(anchors)
	return m
}

// Anchored says whether people has a user-placed face (see Assigned.Anchor).
func (m *Matcher) Anchored(person int64) bool { return m.anchored[person] }

// Match proposes a person for a face currently in `current` (0 for none). It is
// safe for concurrent use.
func (m *Matcher) Match(q []float32, current int64, o AssignOptions) (person int64, sim float32, ok bool) {
	return m.match(q, current, o, nil)
}

// match is Match, seeing only the assigned faces the gate allows when it is not nil.
func (m *Matcher) match(q []float32, current int64, o AssignOptions, g *gate) (person int64, sim float32, ok bool) {
	if current != 0 && m.hasConfirmed[current] {
		if p, s, decided := m.byConfirmed(q, current, o, g); decided {
			return p, s, p != 0
		}
	}
	if p, s, ok := m.anchors.assign(q, o, g); ok {
		return p, s, true
	}
	if current != 0 && m.anchored[current] {
		return 0, 0, false
	}
	return m.all.assign(q, o, g)
}

// byConfirmed is tier 1: it weighs the nearest confirmed face of current against the
// nearest of any other person. decided is false when neither side wins clearly;
// person is 0 when the face stays.
func (m *Matcher) byConfirmed(q []float32, current int64, o AssignOptions, g *gate) (person int64, sim float32, decided bool) {
	if o.MinSim == 0 {
		o.MinSim = 0.5
	}
	own, s := float32(-1), float32(-1)
	var other int64
	for _, c := range m.confirmed {
		if o.Rejected[c.Person] || (o.Self != 0 && c.ID == o.Self) || (g != nil && !g.sees(stampOf(c.Meta))) {
			continue
		}
		d := Dot(q, c.Vec)
		if c.Person == current {
			if d > own {
				own = d
			}
		} else if d > s {
			s, other = d, c.Person
		}
	}
	switch {
	case other != 0 && s >= o.MinSim && s-own >= confirmedMargin:
		return other, s, true
	case own >= o.MinSim && own-s >= confirmedMargin:
		return 0, 0, true
	}
	return 0, 0, false
}

// Options are the clustering parameters.
type Options struct {
	K       int         // neighbours considered per face (default 10)
	MaxDist float32     // largest cosine distance (1 - similarity) of a link (default 0.6)
	MinSize int         // smallest cluster kept (default 5)
	Stop    func() bool // when it returns true Cluster gives up and returns nil
}

// Cluster groups vectors. Two faces are linked when each is among the other's
// K nearest and their cosine distance is at most MaxDist; clusters are the
// connected components of those links, and those smaller than MinSize are
// dropped (their faces stay unassigned). Requiring the link to be mutual
// keeps one common face from chaining two people together. Members are in
// ascending order and clusters are ordered by their first member. The work is
// quadratic in len(vecs): the caller bounds it.
func Cluster(vecs [][]float32, o Options) [][]int {
	if o.K == 0 {
		o.K = 10
	}
	if o.MaxDist == 0 {
		o.MaxDist = 0.6
	}
	if o.MinSize == 0 {
		o.MinSize = 5
	}
	n := len(vecs)
	knn := make([]map[int]bool, n)
	for i, v := range vecs {
		if o.Stop != nil && o.Stop() {
			return nil
		}
		nn := Nearest(v, vecs, o.K, func(j int) bool { return j == i })
		m := make(map[int]bool, len(nn))
		for _, x := range nn {
			if 1-x.Sim <= o.MaxDist {
				m[x.Index] = true
			}
		}
		knn[i] = m
	}
	parent := make([]int, n)
	for i := range parent {
		parent[i] = i
	}
	var find func(int) int
	find = func(x int) int {
		for parent[x] != x {
			parent[x] = parent[parent[x]]
			x = parent[x]
		}
		return x
	}
	for i := 0; i < n; i++ {
		for j := range knn[i] {
			if j > i && knn[j][i] {
				ri, rj := find(i), find(j)
				if ri != rj {
					if ri < rj {
						parent[rj] = ri
					} else {
						parent[ri] = rj
					}
				}
			}
		}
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
