package audit

import (
	"sort"
	"sync"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

// Thresholds are the cosines whose share of pairs at or above is reported.
var Thresholds = []float64{0.3, 0.4, 0.5, 0.6, 0.7}

// Dist summarises cosines. Share[i] is the fraction of the pairs at or above Thresholds[i]. With no pairs N is
// 0 and everything else is zero (the text leaves it out).
type Dist struct {
	N      int       `json:"n"`
	Mean   float64   `json:"mean"`
	P5     float64   `json:"p5"`
	P25    float64   `json:"p25"`
	Median float64   `json:"median"`
	P75    float64   `json:"p75"`
	P95    float64   `json:"p95"`
	P99    float64   `json:"p99"`
	Max    float64   `json:"max"`
	Share  []float64 `json:"share_at_or_above"`
}

// Bucket is the pairs whose two dates are a given time apart.
type Bucket struct {
	Gap  string `json:"gap"`
	Dist Dist   `json:"dist"`
}

// ByGap is one set of pairs, as a whole and split by the time between the photos' dates. Pairs is how many
// there are in all and Sampled how many were compared (all of them when the set is small).
type ByGap struct {
	Pairs   int64    `json:"pairs"`
	Sampled int      `json:"sampled"`
	All     Dist     `json:"all"`
	Buckets []Bucket `json:"buckets"`
}

// SamePhoto is the pairs of faces within one photo: certainly different people (a mirror aside).
type SamePhoto struct {
	Pairs           int64 `json:"pairs"`
	Sampled         int   `json:"sampled"`
	All             Dist  `json:"all"`
	SamePerson      Dist  `json:"in_the_same_person"`
	DifferentPeople Dist  `json:"in_different_people"`
	SomeUnassigned  Dist  `json:"with_an_unassigned_face"`
}

// CosineSection is the cosine distributions.
type CosineSection struct {
	Thresholds     []float64 `json:"thresholds"`
	SamePhoto      SamePhoto `json:"same_photo"`
	SamePersonUser ByGap     `json:"same_person_user_placed"`
	DifferentUser  ByGap     `json:"different_people_user_placed"`
	SamePersonAny  ByGap     `json:"same_person_any_assignment"`
}

var gapNames = []string{"under 3 months", "3-12 months", "1-2 years", "2-5 years", "over 5 years", "unknown"}

// gapOf is the bucket of two faces' dates: how far apart the photos were taken, or unknown (the last bucket) when
// either date is not trustworthy. A month is taken as 30 days, a year as 365.
func gapOf(a, b *mirror.Face) int {
	if !a.DateTrusted() || !b.DateTrusted() {
		return len(gapNames) - 1
	}
	days := a.Taken.Sub(b.Taken).Hours() / 24
	if days < 0 {
		days = -days
	}
	switch {
	case days < 90:
		return 0
	case days < 365:
		return 1
	case days < 2*365:
		return 2
	case days < 5*365:
		return 3
	}
	return 4
}

type pair struct{ a, b int32 }

func cosines(faces []mirror.Face, o Options) CosineSection {
	c := CosineSection{Thresholds: Thresholds}
	byPhoto, byUser, byPerson := map[int64][]int32{}, map[int64][]int32{}, map[int64][]int32{}
	var placed []int32
	for i := range faces {
		f := &faces[i]
		byPhoto[f.Photo] = append(byPhoto[f.Photo], int32(i))
		if f.Person == 0 {
			continue
		}
		byPerson[f.Person] = append(byPerson[f.Person], int32(i))
		if f.By == "user" {
			byUser[f.Person] = append(byUser[f.Person], int32(i))
			placed = append(placed, int32(i))
		}
	}
	// The maps give no order, and a sample depends on it.
	groups := func(m map[int64][]int32) [][]int32 {
		var gs [][]int32
		for _, g := range m {
			gs = append(gs, g)
		}
		sort.Slice(gs, func(i, j int) bool { return gs[i][0] < gs[j][0] })
		return gs
	}

	// Same photo.
	ps, total := groupPairs(groups(byPhoto), o.Pairs, 1)
	vals := cosineOf(faces, ps, o.Workers)
	var all, same, different, loose []float32
	for k, p := range ps {
		a, b := &faces[p.a], &faces[p.b]
		all = append(all, vals[k])
		switch {
		case a.Person == 0 || b.Person == 0:
			loose = append(loose, vals[k])
		case a.Person == b.Person:
			same = append(same, vals[k])
		default:
			different = append(different, vals[k])
		}
	}
	c.SamePhoto = SamePhoto{Pairs: total, Sampled: len(ps), All: summarise(all), SamePerson: summarise(same), DifferentPeople: summarise(different), SomeUnassigned: summarise(loose)}

	// The others, by the gap between the dates.
	person := func(i int32) int64 { return faces[i].Person }
	ps, total = groupPairs(groups(byUser), o.Pairs, 2)
	c.SamePersonUser = byGap(faces, ps, total, o.Workers)
	ps, total = crossPairs(placed, person, o.Pairs, 3)
	c.DifferentUser = byGap(faces, ps, total, o.Workers)
	ps, total = groupPairs(groups(byPerson), o.Pairs, 4)
	c.SamePersonAny = byGap(faces, ps, total, o.Workers)
	return c
}

func byGap(faces []mirror.Face, ps []pair, total int64, workers int) ByGap {
	vals := cosineOf(faces, ps, workers)
	buckets := make([][]float32, len(gapNames))
	for k, p := range ps {
		g := gapOf(&faces[p.a], &faces[p.b])
		buckets[g] = append(buckets[g], vals[k])
	}
	r := ByGap{Pairs: total, Sampled: len(ps), All: summarise(vals)}
	for g, name := range gapNames {
		r.Buckets = append(r.Buckets, Bucket{Gap: name, Dist: summarise(buckets[g])})
	}
	return r
}

// cosineOf is the cosine of each pair, spread over the cores.
func cosineOf(faces []mirror.Face, ps []pair, workers int) []float32 {
	out := make([]float32, len(ps))
	const chunk = 4096
	var wg sync.WaitGroup
	var mu sync.Mutex
	next := 0
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				from := next
				next += chunk
				mu.Unlock()
				if from >= len(ps) {
					return
				}
				for k := from; k < min(from+chunk, len(ps)); k++ {
					out[k] = cluster.Dot(faces[ps[k].a].Vec, faces[ps[k].b].Vec)
				}
			}
		}()
	}
	wg.Wait()
	return out
}

// summarise sorts v and describes it.
func summarise(v []float32) Dist {
	d := Dist{N: len(v), Share: make([]float64, len(Thresholds))}
	if len(v) == 0 {
		return d
	}
	sort.Slice(v, func(i, j int) bool { return v[i] < v[j] })
	var sum float64
	for _, x := range v {
		sum += float64(x)
	}
	d.Mean = sum / float64(len(v))
	q := func(p float64) float64 { return float64(v[int(p*float64(len(v)-1)+0.5)]) }
	d.P5, d.P25, d.Median, d.P75, d.P95, d.P99, d.Max = q(0.05), q(0.25), q(0.5), q(0.75), q(0.95), q(0.99), float64(v[len(v)-1])
	for i, t := range Thresholds {
		at := sort.Search(len(v), func(k int) bool { return float64(v[k]) >= t })
		d.Share[i] = float64(len(v)-at) / float64(len(v))
	}
	return d
}

// mix64 is a splitmix64 step: a cheap, well-spread hash, here of a counter, so that a sample is the same every time.
func mix64(x uint64) uint64 {
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

func choose2(n int) int64 { return int64(n) * int64(n-1) / 2 }

// groupPairs is the pairs of faces within each group. There are total of them; if that is no more than limit they are
// all returned, else limit are drawn uniformly (with replacement) by a hash of a counter and the seed, so the same
// faces give the same sample.
func groupPairs(groups [][]int32, limit int, seed uint64) (ps []pair, total int64) {
	cum := make([]int64, len(groups))
	for i, g := range groups {
		total += choose2(len(g))
		cum[i] = total
	}
	if total <= int64(limit) {
		for _, g := range groups {
			for i := range g {
				for j := i + 1; j < len(g); j++ {
					ps = append(ps, pair{g[i], g[j]})
				}
			}
		}
		return ps, total
	}
	ps = make([]pair, 0, limit)
	for k := uint64(0); k < uint64(limit); k++ {
		h := mix64(seed<<32 ^ k)
		r := int64(h % uint64(total))
		g := groups[sort.Search(len(cum), func(i int) bool { return cum[i] > r })]
		i := int(mix64(h) % uint64(len(g)))
		j := int(mix64(h+1) % uint64(len(g)-1))
		if j >= i {
			j++
		}
		ps = append(ps, pair{g[i], g[j]})
	}
	return ps, total
}

// crossPairs is the pairs of faces of different people, over the faces given (person says whose each is). Small sets
// are enumerated; for the rest pairs of faces are drawn as groupPairs does, and a draw of two faces of one person is
// drawn again.
func crossPairs(faces []int32, person func(int32) int64, limit int, seed uint64) (ps []pair, total int64) {
	n := len(faces)
	count := map[int64]int{}
	for _, f := range faces {
		count[person(f)]++
	}
	total = choose2(n)
	for _, c := range count {
		total -= choose2(c)
	}
	if total <= int64(limit) && choose2(n) <= 20*int64(limit) {
		for i := range faces {
			for j := i + 1; j < n; j++ {
				if person(faces[i]) != person(faces[j]) {
					ps = append(ps, pair{faces[i], faces[j]})
				}
			}
		}
		return ps, total
	}
	if total == 0 {
		return nil, 0
	}
	ps = make([]pair, 0, limit)
	for k := uint64(0); len(ps) < limit && k < 100*uint64(limit); k++ {
		h := mix64(seed<<32 ^ k)
		a, b := faces[h%uint64(n)], faces[mix64(h)%uint64(n)]
		if a != b && person(a) != person(b) {
			ps = append(ps, pair{a, b})
		}
	}
	return ps, total
}
