package cluster

import (
	"runtime"
	"sort"
	"sync"
)

// Person is one person's faces, for Similarities.
type Person struct {
	ID   int64
	IDs  []int64     // face ids
	Vecs [][]float32 // their embeddings, parallel to IDs
}

// PairScore is how alike two people are, with the faces that show it best.
type PairScore struct {
	A, B           int64 // A < B
	Score          float32
	FacesA, FacesB []int64 // best first, at most SimOptions.Show each
}

// SimOptions tune Similarities. Zero values are the defaults.
type SimOptions struct {
	Sample     int         // faces compared per person (default 48): a deterministic spread, not the nearest
	Coarse     int         // faces per person in the cheap first pass (default 8)
	Best       int         // each face's best this-many similarities are averaged (default 3)
	MinFaces   int         // people with fewer faces are left out (default 3)
	Floor      float32     // pairs scoring less are dropped (default 0.30)
	PerPerson  int         // at most this many pairs are kept for each person (default 15)
	Candidates int         // pairs of a person that pass the cheap pass whatever their score (default 24)
	Show       int         // representative faces per side (default 8)
	Workers    int         // default GOMAXPROCS
	Stop       func() bool // when it returns true the work is abandoned and the result is meaningless
}

func (o *SimOptions) defaults() {
	set := func(p *int, v int) {
		if *p == 0 {
			*p = v
		}
	}
	set(&o.Sample, 48)
	set(&o.Coarse, 8)
	set(&o.Best, 3)
	set(&o.MinFaces, 3)
	set(&o.PerPerson, 15)
	set(&o.Candidates, 24)
	set(&o.Show, 8)
	set(&o.Workers, runtime.GOMAXPROCS(0))
	if o.Floor == 0 {
		o.Floor = 0.30
	}
}

// Similarities scores every pair of people and returns those worth showing.
//
// The score of two people is, taking the one with fewer faces as S and the other
// as T: for each face of S, the mean of its Best (3) highest cosine similarities
// to faces of T, then the mean of that over the faces of S. Cosine of two centroids
// is a poor measure for a person who spans years (a child's centroid is the middle
// of faces that look alike only neighbour by neighbour), so no centroid is used:
// a face of S is matched to the faces of T that look most like it, which for a
// child are the ones of about the same age. Averaging the best few, not taking the
// best one, keeps one wrong face (a mis-clustered stranger, two near-identical
// frames) from deciding. Averaging over S means every face of the smaller person
// has to find company in the larger one, so a small piece of a big person scores as
// high as the whole of them, which is what a fragment should do, and a big person
// does not score high just because some of their faces look like some other face.
// The score is clipped to 0..1.
//
// Cost: each person is reduced to a deterministic sample of at most Sample faces
// (spread by a hash of the face id, so not biased to the first photos). A cheap
// pass scores all pairs on Coarse faces per person (8 x 8 per pair); a pair gets the
// full score only if it is among the Candidates best for either person, or, up to
// four times as many, within reach of Floor on the cheap score. The work is spread over Workers cores.
//
// Representative faces: of S the Show faces whose best match in T is highest, of T
// the Show faces with the highest best match in S, best first.
//
// Pairs are kept when they reach Floor and are among the PerPerson best of at
// least one of the two people. Result order: score descending, then ids.
func Similarities(people []Person, o SimOptions) []PairScore {
	o.defaults()
	type prepared struct {
		id         int64
		n          int // real number of faces
		ids        []int64
		vecs       [][]float32
		coarseVecs [][]float32
	}
	var ps []prepared
	for _, p := range people {
		if len(p.IDs) < o.MinFaces || len(p.IDs) != len(p.Vecs) {
			continue
		}
		order := make([]int, len(p.IDs))
		for i := range order {
			order[i] = i
		}
		sort.Slice(order, func(a, b int) bool { return mix64(uint64(p.IDs[order[a]])) < mix64(uint64(p.IDs[order[b]])) })
		k := min(o.Sample, len(order))
		q := prepared{id: p.ID, n: len(p.IDs), ids: make([]int64, k), vecs: make([][]float32, k)}
		for i := 0; i < k; i++ {
			q.ids[i], q.vecs[i] = p.IDs[order[i]], p.Vecs[order[i]]
		}
		q.coarseVecs = q.vecs[:min(o.Coarse, k)]
		ps = append(ps, q)
	}
	n := len(ps)
	sort.Slice(ps, func(i, j int) bool { return ps[i].id < ps[j].id })
	if n < 2 {
		return nil
	}
	// smaller returns the index of S and T for a pair.
	order := func(i, j int) (s, t int) {
		if ps[i].n < ps[j].n || ps[i].n == ps[j].n && ps[i].id < ps[j].id {
			return i, j
		}
		return j, i
	}
	score := func(sv, tv [][]float32, wantFaces bool) (float32, []int, []int) {
		k := min(o.Best, len(tv))
		var total float32
		var rowBest, colBest []float32
		if wantFaces {
			rowBest, colBest = make([]float32, len(sv)), make([]float32, len(tv))
			for i := range colBest {
				colBest[i] = -2
			}
		}
		top := make([]float32, k)
		for si, s := range sv {
			for i := range top {
				top[i] = -2
			}
			best := float32(-2)
			for ti, t := range tv {
				d := dot(s, t)
				if d > top[k-1] {
					j := k - 1
					for j > 0 && top[j-1] < d {
						top[j] = top[j-1]
						j--
					}
					top[j] = d
				}
				best = max(best, d)
				if wantFaces && d > colBest[ti] {
					colBest[ti] = d
				}
			}
			var m float32
			for _, v := range top {
				m += v
			}
			total += m / float32(k)
			if wantFaces {
				rowBest[si] = best
			}
		}
		sc := total / float32(len(sv))
		if !wantFaces {
			return sc, nil, nil
		}
		rank := func(vals []float32) []int {
			idx := make([]int, len(vals))
			for i := range idx {
				idx[i] = i
			}
			sort.SliceStable(idx, func(a, b int) bool { return vals[idx[a]] > vals[idx[b]] })
			return idx[:min(o.Show, len(idx))]
		}
		return sc, rank(rowBest), rank(colBest)
	}

	parallel := func(jobs int, f func(i int)) {
		var wg sync.WaitGroup
		var mu sync.Mutex
		next := 0
		for w := 0; w < o.Workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					mu.Lock()
					i := next
					next++
					mu.Unlock()
					if i >= jobs || (o.Stop != nil && o.Stop()) {
						return
					}
					f(i)
				}
			}()
		}
		wg.Wait()
	}

	// Cheap pass: row i holds the coarse scores of (i, j) for j > i.
	coarse := make([][]float32, n)
	parallel(n, func(i int) {
		row := make([]float32, n-i-1)
		for j := i + 1; j < n; j++ {
			s, t := order(i, j)
			row[j-i-1], _, _ = score(ps[s].coarseVecs, ps[t].coarseVecs, false)
		}
		coarse[i] = row
	})
	if o.Stop != nil && o.Stop() {
		return nil // rows a worker never started are nil
	}
	// The cheap score is noisier and, taken on few faces, lower than the full one for the same pair.
	reach := o.Floor - 0.12
	want := candidatePairs(coarse, n, o.Candidates, reach)
	jobs := make([][2]int, 0, len(want))
	for p := range want {
		jobs = append(jobs, p)
	}
	sort.Slice(jobs, func(a, b int) bool {
		if jobs[a][0] != jobs[b][0] {
			return jobs[a][0] < jobs[b][0]
		}
		return jobs[a][1] < jobs[b][1]
	})
	full := make([]PairScore, len(jobs))
	parallel(len(jobs), func(k int) {
		i, j := jobs[k][0], jobs[k][1]
		s, t := order(i, j)
		sc, rs, rt := score(ps[s].vecs, ps[t].vecs, true)
		pair := PairScore{A: ps[s].id, B: ps[t].id, Score: min(max(sc, 0), 1)}
		for _, x := range rs {
			pair.FacesA = append(pair.FacesA, ps[s].ids[x])
		}
		for _, x := range rt {
			pair.FacesB = append(pair.FacesB, ps[t].ids[x])
		}
		if pair.A > pair.B {
			pair.A, pair.B, pair.FacesA, pair.FacesB = pair.B, pair.A, pair.FacesB, pair.FacesA
		}
		full[k] = pair
	})
	if o.Stop != nil && o.Stop() {
		return nil // pairs a worker never scored are zero
	}

	// Floor, then the best PerPerson of each person.
	var above []PairScore
	for _, p := range full {
		if p.Score >= o.Floor {
			above = append(above, p)
		}
	}
	sort.Slice(above, func(a, b int) bool {
		x, y := above[a], above[b]
		if x.Score != y.Score {
			return x.Score > y.Score
		}
		if x.A != y.A {
			return x.A < y.A
		}
		return x.B < y.B
	})
	count := map[int64]int{}
	var out []PairScore
	for _, p := range above {
		if count[p.A] < o.PerPerson || count[p.B] < o.PerPerson {
			out = append(out, p)
			count[p.A]++
			count[p.B]++
		}
	}
	return out
}

// dot is the cosine similarity of two L2-normalised vectors, with four accumulators, which the compiler can keep
// in registers. A longer b is read as far as a goes; a shorter one panics.
func dot(a, b []float32) float32 {
	if len(a) == 0 {
		return 0
	}
	_ = b[len(a)-1] // a shorter b panics, even when its capacity would allow the reslice
	b = b[:len(a)]
	var s0, s1, s2, s3 float32
	i := 0
	for ; i+4 <= len(a); i += 4 {
		s0 += a[i] * b[i]
		s1 += a[i+1] * b[i+1]
		s2 += a[i+2] * b[i+2]
		s3 += a[i+3] * b[i+3]
	}
	for ; i < len(a); i++ {
		s0 += a[i] * b[i]
	}
	return s0 + s1 + s2 + s3
}

// mix64 is a splitmix64 step: a cheap, well-spread hash of a face id.
func mix64(x uint64) uint64 {
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

// candidatePairs picks the pairs worth a full score from the cheap pass, where coarse[i][j-i-1] is the cheap
// score of (i, j) for j > i. Each person's best candidates pairs are taken, and more of those with a cheap
// score of at least reach, up to four times as many: a library full of lookalikes costs at most that, not every
// pair. Only each person's top 4*candidates are held while scanning, never all n(n-1) of them.
func candidatePairs(coarse [][]float32, n, candidates int, reach float32) map[[2]int]bool {
	type cand struct {
		j int
		c float32
	}
	limit := 4 * candidates
	want := map[[2]int]bool{}
	best := make([]cand, 0, min(limit, n))
	for i := 0; i < n; i++ {
		best = best[:0] // best first; of equal scores the lower j stays ahead
		for j := 0; j < n; j++ {
			if j == i {
				continue
			}
			c := coarse[min(i, j)][max(i, j)-min(i, j)-1]
			if len(best) == limit && c <= best[limit-1].c {
				continue
			}
			if len(best) < limit {
				best = append(best, cand{})
			}
			k := len(best) - 1
			for k > 0 && best[k-1].c < c {
				best[k] = best[k-1]
				k--
			}
			best[k] = cand{j, c}
		}
		for k, c := range best {
			if k >= candidates && c.c < reach {
				break
			}
			want[[2]int{min(i, c.j), max(i, c.j)}] = true
		}
	}
	return want
}
