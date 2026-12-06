package cluster

import (
	"sort"
	"time"
)

const (
	repSample  = 300  // faces a face is compared with, at most
	repFaces   = 12   // suggested pictures
	repCore    = 5    // faces of the core
	repPerYear = 2    // suggested pictures of one calendar year, when there are enough years
	repCoreMin = 0.5  // cosine a core face must reach to the core's first face
	repDupSim  = 0.95 // from this cosine two faces are taken as frames of one moment
)

// Typical picks, for one person, the faces to suggest as their picture and the core: a few faces that are
// certainly one individual, which a rebuild keeps as seeds. placed, parallel to the faces, marks those a user
// placed in the person; it may be nil. Both lists are best first. Meta may be missing or short: a face
// without it has no photo and no date.
//
// Typicality of a face is the mean of its best half of cosines to a deterministic sample of at most 300 of the
// person's faces (chosen by a hash of the face id, as Similarities does, so a person of 13,000 faces costs
// 300 comparisons a face, not 13,000). Not the mean to all of them, which rewards the blurry middle: a child's
// faces resemble those of their own age, and a mix of two individuals has a middle that is neither. Not the best
// three, as in the merge score, either, because then a face of a small group scores as high as one of a large
// group. With the best half, a face of the larger individual of a 70/30 mix finds its whole half in its own
// group, while a face of the smaller one has to fill the half with 20% of strangers, so the dominant individual
// is the most typical. (A 50/50 mix has no dominant one.)
//
// Faces: the most typical first, taking a face only if no face of its photo is taken, it is not a near
// duplicate (cosine 0.95 or more) of one taken, and its calendar year has fewer than 2 taken, so that a child
// gets choices at different ages (equal typicality, the newer first). Undated faces are in no year. If that
// leaves fewer than 12 (one year of photos), the best of the rest fill up under the first two rules.
//
// Core: the most typical face of those a user placed, or, if none, the most typical face, then up to four more,
// the most similar to it first, each at least 0.5 cosine to it, from another photo, and under 0.95 to every
// face already in the core. A user's word outranks typicality, so a placed face leads.
//
// A person of fewer than 3 faces gets them as they are (lowest ids first) and no statistics.
func Typical(p DatedPerson, placed []bool) (faces, core []int64) {
	n := len(p.IDs)
	if n == 0 || len(p.Vecs) != n {
		return nil, nil
	}
	if n < 3 {
		ids := append([]int64(nil), p.IDs...)
		sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
		return ids, ids
	}
	meta := func(i int) Meta {
		if i < len(p.Meta) {
			return p.Meta[i]
		}
		return Meta{}
	}
	photo := func(i int) int64 { // a face with no photo is alone in one
		if ph := meta(i).Photo; ph != 0 {
			return ph
		}
		return -1 - p.IDs[i]
	}

	// The sample.
	order := make([]int, n)
	for i := range order {
		order[i] = i
	}
	sort.Slice(order, func(a, b int) bool { return mix64(uint64(p.IDs[order[a]])) < mix64(uint64(p.IDs[order[b]])) })
	sample := order[:min(repSample, n)]

	typ := make([]float32, n)
	cos := make([]float32, 0, len(sample))
	for i := 0; i < n; i++ {
		cos = cos[:0]
		for _, j := range sample {
			if j != i {
				cos = append(cos, dot(p.Vecs[i], p.Vecs[j]))
			}
		}
		sort.Slice(cos, func(a, b int) bool { return cos[a] > cos[b] })
		best := cos[:(len(cos)+1)/2]
		var sum float32
		for _, c := range best {
			sum += c
		}
		typ[i] = sum / float32(len(best))
	}
	ranked := make([]int, n) // most typical first
	for i := range ranked {
		ranked[i] = i
	}
	sort.Slice(ranked, func(a, b int) bool {
		x, y := ranked[a], ranked[b]
		if typ[x] != typ[y] {
			return typ[x] > typ[y]
		}
		if tx, ty := meta(x).Taken, meta(y).Taken; !tx.Equal(ty) {
			return tx.After(ty)
		}
		return p.IDs[x] < p.IDs[y]
	})

	// pick takes faces in order while accept says yes, up to limit, adding to chosen.
	var chosen []int
	photos := map[int64]bool{}
	pick := func(from []int, limit int, accept func(i int) bool, took func(i int)) {
		for _, i := range from {
			if len(chosen) >= limit {
				return
			}
			if photos[photo(i)] || !accept(i) {
				continue
			}
			dup := false
			for _, c := range chosen {
				if dot(p.Vecs[i], p.Vecs[c]) >= repDupSim {
					dup = true
					break
				}
			}
			if !dup {
				chosen = append(chosen, i)
				photos[photo(i)] = true
				took(i)
			}
		}
	}

	years := map[int]int{}
	year := func(i int) (int, bool) {
		if t := meta(i).Taken; !t.IsZero() {
			return t.In(time.UTC).Year(), true
		}
		return 0, false
	}
	pick(ranked, repFaces, func(i int) bool {
		y, ok := year(i)
		return !ok || years[y] < repPerYear
	}, func(i int) {
		if y, ok := year(i); ok {
			years[y]++
		}
	})
	pick(ranked, repFaces, func(int) bool { return true }, func(int) {})
	for _, i := range chosen {
		faces = append(faces, p.IDs[i])
	}

	// The core.
	seed := -1
	for _, i := range ranked {
		if i < len(placed) && placed[i] {
			seed = i
			break
		}
	}
	if seed < 0 {
		seed = ranked[0]
	}
	near := make([]float32, n)
	for i := range near {
		near[i] = dot(p.Vecs[i], p.Vecs[seed])
	}
	byNear := make([]int, 0, n)
	for _, i := range ranked {
		if i != seed && near[i] >= repCoreMin {
			byNear = append(byNear, i)
		}
	}
	sort.SliceStable(byNear, func(a, b int) bool { return near[byNear[a]] > near[byNear[b]] })
	chosen, photos = []int{seed}, map[int64]bool{photo(seed): true}
	pick(byNear, repCore, func(int) bool { return true }, func(int) {})
	for _, i := range chosen {
		core = append(core, p.IDs[i])
	}
	return faces, core
}
