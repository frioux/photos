package cluster

import (
	"math"
	"math/rand"
	"reflect"
	"slices"
	"testing"
	"time"
)

var day = 24 * time.Hour

func at(days int) time.Time {
	return time.Date(2015, 1, 1, 0, 0, 0, 0, time.UTC).Add(time.Duration(days) * day)
}

// blend is the unit vector in the direction of the weighted sum of vs.
func blend(vs [][]float32, w []float32) []float32 {
	out := make([]float32, len(vs[0]))
	for i, v := range vs {
		for k := range out {
			out[k] += w[i] * v[k]
		}
	}
	return normalize(out)
}

// siblings makes two identities whose faces are alike (cosine about 0.45 between their faces, 0.8 within), and
// n photos that each hold one face of each. Photo ids start at 1; the first n faces are the elder's.
func siblings(rng *rand.Rand, n int) (vecs [][]float32, meta []Meta) {
	c, a, b := unitRand(rng), unitRand(rng), unitRand(rng)
	ia, ib := blend([][]float32{c, a}, []float32{1, 0.9}), blend([][]float32{c, b}, []float32{1, 0.9})
	for i := 0; i < n; i++ {
		vecs = append(vecs, faceNear(rng, ia, 0.5))
		meta = append(meta, Meta{Photo: int64(i + 1)})
	}
	for i := 0; i < n; i++ {
		vecs = append(vecs, faceNear(rng, ib, 0.5))
		meta = append(meta, Meta{Photo: int64(i + 1)})
	}
	return
}

func TestSiblingsWhoSharePhotosAreOneBlobWithoutTheRuleAndTwoWith(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	vecs, meta := siblings(rng, 15)
	if got := Cluster(vecs, Options{K: 40}); len(got) != 1 {
		t.Fatalf("the plain rule should chain the siblings into one blob, got %d clusters", len(got))
	}
	o := ConstrainedOptions{K: 40, MinSim: 0.4}
	if got := ClusterConstrained(vecs, meta, o); len(got) != 1 {
		t.Fatalf("with no DupSim the photos are ignored: %d clusters", len(got))
	}
	o.DupSim = 0.6
	got := ClusterConstrained(vecs, meta, o)
	if len(got) != 2 || len(got[0]) != 15 || len(got[1]) != 15 {
		t.Fatalf("want two clusters of 15, got %v", got)
	}
	for _, g := range got {
		for _, i := range g {
			if (i < 15) != (g[0] < 15) {
				t.Fatalf("a cluster mixes the siblings: %v", g)
			}
		}
	}
}

func TestTheSameFaceTwiceInOnePhotoDoesNotBlock(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	id := unitRand(rng)
	var vecs [][]float32
	var meta []Meta
	for p := 1; p <= 10; p++ {
		f := faceNear(rng, id, 0.5)
		vecs = append(vecs, f, faceNear(rng, f, 0.1)) // a mirror or a second detection: cosine about 0.99
		meta = append(meta, Meta{Photo: int64(p)}, Meta{Photo: int64(p)})
	}
	got := ClusterConstrained(vecs, meta, ConstrainedOptions{K: 20, Constraints: Constraints{DupSim: 0.6}})
	if len(got) != 1 || len(got[0]) != 20 {
		t.Fatalf("want one cluster of 20, got %d clusters", len(got))
	}
}

// A person's faces drift over ten years, each age like the next but not like the first; dates keep them one
// cluster. Two groups of the same look five years apart are one cluster without a window and two with it.
func TestWindowKeepsADriftingPersonAndSeparatesLookalikesOfOtherYears(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	x, y := unitRand(rng), unitRand(rng)
	var vecs [][]float32
	var meta []Meta
	for step := 0; step < 40; step++ { // a quarter of a year apart, a turn of 0.12 rad each
		th := 0.12 * float64(step)
		id := blend([][]float32{x, y}, []float32{float32(cosf(th)), float32(sinf(th))})
		for k := 0; k < 3; k++ {
			vecs = append(vecs, faceNear(rng, id, 0.25))
			meta = append(meta, Meta{Taken: at(step * 90)})
		}
	}
	o := ConstrainedOptions{K: 10, MinSim: 0.4, Constraints: Constraints{Window: 365 * day}}
	if got := ClusterConstrained(vecs, meta, o); len(got) != 1 {
		t.Fatalf("the drifting person should stay one cluster, got %d", len(got))
	}

	id := unitRand(rng)
	vecs, meta = nil, nil
	for k := 0; k < 10; k++ {
		vecs = append(vecs, faceNear(rng, id, 0.5))
		meta = append(meta, Meta{Taken: at(k)})
	}
	for k := 0; k < 10; k++ {
		vecs = append(vecs, faceNear(rng, id, 0.5))
		meta = append(meta, Meta{Taken: at(5*365 + k)})
	}
	if got := ClusterConstrained(vecs, meta, ConstrainedOptions{}); len(got) != 1 {
		t.Fatalf("with no window: want one cluster, got %d", len(got))
	}
	o = ConstrainedOptions{Constraints: Constraints{Window: 365 * day}}
	if got := ClusterConstrained(vecs, meta, o); len(got) != 2 {
		t.Fatalf("with a window: want two clusters, got %d", len(got))
	}
}

func TestUndatedFacesLinkToEverythingUnlessNoUndated(t *testing.T) {
	rng := rand.New(rand.NewSource(4))
	id := unitRand(rng)
	var vecs [][]float32
	var meta []Meta
	for k := 0; k < 6; k++ {
		vecs = append(vecs, faceNear(rng, id, 0.4))
		meta = append(meta, Meta{Taken: at(k)})
	}
	for k := 0; k < 6; k++ {
		vecs = append(vecs, faceNear(rng, id, 0.4))
		meta = append(meta, Meta{Taken: at(4000 + k)})
	}
	for k := 0; k < 6; k++ {
		vecs = append(vecs, faceNear(rng, id, 0.4))
		meta = append(meta, Meta{}) // undated
	}
	c := Constraints{Window: 30 * day}
	if got := ClusterConstrained(vecs, meta, ConstrainedOptions{K: 30, Constraints: c}); len(got) != 1 {
		t.Fatalf("undated faces should bridge: %d clusters", len(got))
	}
	c.NoUndated = true
	got := ClusterConstrained(vecs, meta, ConstrainedOptions{K: 30, Constraints: c})
	if len(got) != 2 {
		t.Fatalf("with NoUndated: want the two dated groups, got %d clusters", len(got))
	}
	for _, g := range got {
		for _, i := range g {
			if i >= 12 {
				t.Fatalf("an undated face was clustered: %v", g)
			}
		}
	}
}

func TestWithoutDatesOrPhotosClusteringIsThePlainRule(t *testing.T) {
	rng := rand.New(rand.NewSource(5))
	var vecs [][]float32
	for p := 0; p < 6; p++ {
		id := unitRand(rng)
		for k := 0; k < 12; k++ {
			vecs = append(vecs, faceNear(rng, id, 0.6))
		}
	}
	want := Cluster(vecs, Options{})
	if got := ClusterConstrained(vecs, make([]Meta, len(vecs)), ConstrainedOptions{Constraints: Constraints{DupSim: 0.6, Window: 365 * day}}); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if got := ClusterConstrained(vecs, nil, ConstrainedOptions{}); !reflect.DeepEqual(got, want) {
		t.Fatalf("nil meta: got %v want %v", got, want)
	}
}

func TestClusterLinksReusesTheSearch(t *testing.T) {
	rng := rand.New(rand.NewSource(6))
	vecs, meta := siblings(rng, 12)
	knn := KNN(vecs, meta, KNNOptions{K: 30})
	for _, dup := range []float32{0, 0.6} {
		o := ConstrainedOptions{K: 30, Constraints: Constraints{DupSim: dup}}
		if a, b := ClusterLinks(vecs, meta, knn, o), ClusterConstrained(vecs, meta, o); !reflect.DeepEqual(a, b) {
			t.Fatalf("dup %v: %v != %v", dup, a, b)
		}
	}
	stop := func() bool { return true }
	if KNN(vecs, meta, KNNOptions{Stop: stop}) != nil || ClusterConstrained(vecs, meta, ConstrainedOptions{Stop: stop}) != nil {
		t.Fatal("Stop should give nil")
	}
}

func TestMatchConstrainedWindowAndSamePhoto(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	id := unitRand(rng)
	var assigned []Assigned
	var next int64
	add := func(person int64, v []float32, m Meta) {
		next++
		assigned = append(assigned, Assigned{ID: next, Vec: v, Person: person, Meta: m})
	}
	// Person 1 is dated 2015 and looks very like the query; person 2 is dated 2025 and looks less like it.
	for k := 0; k < 8; k++ {
		add(1, faceNear(rng, id, 0.2), Meta{Photo: int64(100 + k), Taken: at(k)})
	}
	for k := 0; k < 8; k++ {
		add(2, faceNear(rng, id, 0.7), Meta{Photo: int64(200 + k), Taken: at(3650 + k)})
	}
	m := NewMatcher(assigned)
	q := faceNear(rng, id, 0.2)
	qm := Meta{Photo: 900, Taken: at(3652)}
	o := AssignOptions{}
	if p, _, ok := m.match(q, 0, o, nil); !ok || p != 1 {
		t.Fatalf("plain rule: %v %v", p, ok)
	}
	if p, _, ok := m.MatchConstrained(q, qm, 0, o, Constraints{}, nil); !ok || p != 1 {
		t.Fatalf("no constraints is the plain rule: %v %v", p, ok)
	}
	c := Constraints{Window: 365 * day, DupSim: 0.6}
	if p, _, ok := m.MatchConstrained(q, qm, 0, o, c, nil); !ok || p != 2 {
		t.Fatalf("window: %v %v", p, ok)
	}
	// An undated query sees everyone; a dated one does not see undated faces with NoUndated.
	if p, _, ok := m.MatchConstrained(q, Meta{}, 0, o, c, nil); !ok || p != 1 {
		t.Fatalf("undated query: %v %v", p, ok)
	}
	// Person 2 already has a different face in the query's photo: no proposal for 2.
	other := faceNear(rng, unitRand(rng), 0.2)
	occ := NewOccupancy(assigned)
	occ.Add(900, 2, 9999, other)
	if p, _, ok := m.MatchConstrained(q, qm, 0, o, c, occ); ok {
		t.Fatalf("person 2 has another face in the photo, but proposed %v", p)
	}
	// The same face twice (cosine over DupSim) is no conflict.
	occ = NewOccupancy(assigned)
	occ.Add(900, 2, 9999, faceNear(rng, q, 0.05))
	if p, _, ok := m.MatchConstrained(q, qm, 0, o, c, occ); !ok || p != 2 {
		t.Fatalf("a duplicate should not block: %v %v", p, ok)
	}
	// An undated assigned face is not seen by a dated query with NoUndated.
	add(3, faceNear(rng, q, 0.05), Meta{})
	m = NewMatcher(assigned)
	c.NoUndated = false
	if p, _, ok := m.MatchConstrained(q, qm, 0, AssignOptions{K: 1}, c, nil); !ok || p != 3 {
		t.Fatalf("undated face should be seen: %v %v", p, ok)
	}
	c.NoUndated = true
	if p, _, ok := m.MatchConstrained(q, qm, 0, AssignOptions{K: 1}, c, nil); !ok || p != 2 {
		t.Fatalf("undated face should be hidden: %v %v", p, ok)
	}
}

func TestAcceptAppliesBestFirstAndRechecks(t *testing.T) {
	rng := rand.New(rand.NewSource(8))
	a, b := unitRand(rng), unitRand(rng)
	same := faceNear(rng, a, 0.05)
	props := []Proposal{
		{ID: 1, Meta: Meta{Photo: 5}, Vec: a, Person: 7, Sim: 0.6},
		{ID: 2, Meta: Meta{Photo: 5}, Vec: b, Person: 7, Sim: 0.9},    // best, different face: wins
		{ID: 3, Meta: Meta{Photo: 5}, Vec: same, Person: 7, Sim: 0.5}, // the same face as 1, but 1 is out
		{ID: 4, Meta: Meta{Photo: 6}, Vec: b, Person: 7, Sim: 0.4},    // another photo
	}
	got := NewOccupancy(nil).Accept(props, 0.6)
	var ids []int64
	for _, p := range got {
		ids = append(ids, p.ID)
	}
	if !reflect.DeepEqual(ids, []int64{2, 4}) {
		t.Fatalf("accepted %v", ids)
	}
}

// people builds DatedPersons from vectors and photos.
func dated(id int64, vecs [][]float32, photos []int64, taken func(i int) time.Time) DatedPerson {
	p := DatedPerson{Person: Person{ID: id, Vecs: vecs}}
	for i := range vecs {
		p.IDs = append(p.IDs, id*1000+int64(i))
		m := Meta{Photo: photos[i]}
		if taken != nil {
			m.Taken = taken(i)
		}
		p.Meta = append(p.Meta, m)
	}
	return p
}

func TestMergeScoresRefuseSiblingsWhoSharePhotosAndMergeFragments(t *testing.T) {
	rng := rand.New(rand.NewSource(9))
	c, a, b := unitRand(rng), unitRand(rng), unitRand(rng)
	ia, ib := blend([][]float32{c, a}, []float32{1, 0.9}), blend([][]float32{c, b}, []float32{1, 0.9})
	sibA, sibB := many(rng, ia, 20, 0.5), many(rng, ib, 20, 0.5)
	photos := func(from int64, n int) []int64 {
		out := make([]int64, n)
		for i := range out {
			out[i] = from + int64(i)
		}
		return out
	}
	// 1 and 2 are siblings in the same 20 photos. 3 and 4 are halves of one stranger, in photos of their own.
	d := unitRand(rng)
	stranger := many(rng, d, 24, 0.5)
	people := []DatedPerson{
		dated(1, sibA, photos(1, 20), nil),
		dated(2, sibB, photos(1, 20), nil),
		dated(3, stranger[:12], photos(100, 12), nil),
		dated(4, stranger[12:], photos(200, 12), nil),
	}
	o := MergeScoreOptions{Constraints: Constraints{DupSim: 0.6}, Candidates: SimOptions{Floor: 0.2}}
	scores := MergeScores(people, o)
	by := map[[2]int64]MergeScore{}
	for _, s := range scores {
		by[[2]int64{s.A, s.B}] = s
	}
	sib, frag := by[[2]int64{1, 2}], by[[2]int64{3, 4}]
	if sib.Shared != 20 || frag.Shared != 0 {
		t.Fatalf("shared photos: siblings %d fragments %d", sib.Shared, frag.Shared)
	}
	if sib.Score < 0.3 || frag.Score < 0.6 || sib.Score > frag.Score {
		t.Fatalf("scores: siblings %v fragments %v", sib.Score, frag.Score)
	}
	if frag.UsedA != 12 || frag.UsedB != 12 || frag.CohesionFacesA != 12 || frag.CohesionA < 0.6 {
		t.Fatalf("fragment: %+v", frag)
	}
	// Scores alone would merge both; the shared photos refuse the siblings.
	l := MergeLimits{MinScore: sib.Score - 0.01, MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: NoLimit}
	if got := PickMerges(scores, l); len(got) != 2 {
		t.Fatalf("scores alone: %d merges", len(got))
	}
	l.MaxShared = 2
	got := PickMerges(scores, l)
	if len(got) != 1 || got[0].A != 3 {
		t.Fatalf("MaxShared: %+v", got)
	}
	l = MergeLimits{MinScore: sib.Score - 0.01, MaxShared: NoLimit, MaxSharedFrac: 0.1, Max: NoLimit}
	if got := PickMerges(scores, l); len(got) != 1 {
		t.Fatalf("MaxSharedFrac: %+v", got)
	}
	l = MergeLimits{MinScore: 0.2, MinFaces: 13, MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: NoLimit}
	if got := PickMerges(scores, l); len(got) != 1 || got[0].A != 1 {
		t.Fatalf("MinFaces: %+v", got)
	}
	// Without the rule the shared photos are still counted, but the score is that of a plain comparison.
	o.DupSim = 0
	for _, s := range MergeScores(people, o) {
		if s.A == 1 && s.B == 2 && s.Shared != 20 {
			t.Fatalf("no DupSim: shared %d", s.Shared)
		}
	}
}

func TestMergeScoresWindowComparesOnlyFacesOfTheSameTime(t *testing.T) {
	rng := rand.New(rand.NewSource(10))
	x, y := unitRand(rng), unitRand(rng)
	// One person drifting over 10 years, split into early and late halves, and a second, unrelated drifting
	// person: within the window each half's counterparts are the other half's faces of the same age or none.
	var early, late []([]float32)
	var ed, ld []int
	for step := 0; step < 40; step++ {
		th := 0.12 * float64(step)
		id := blend([][]float32{x, y}, []float32{float32(cosf(th)), float32(sinf(th))})
		for k := 0; k < 2; k++ {
			v := faceNear(rng, id, 0.25)
			if k == 0 {
				early, ed = append(early, v), append(ed, step*90)
			} else {
				late, ld = append(late, v), append(ld, step*90+10)
			}
		}
	}
	pa := dated(1, early, make([]int64, len(early)), func(i int) time.Time { return at(ed[i]) })
	pb := dated(2, late, make([]int64, len(late)), func(i int) time.Time { return at(ld[i]) })
	pc := dated(3, many(rng, unitRand(rng), 20, 0.5), make([]int64, 20), func(i int) time.Time { return at(i * 90) })
	o := MergeScoreOptions{Constraints: Constraints{Window: 180 * day}, Candidates: SimOptions{Floor: 0.1}}
	var ab MergeScore
	for _, s := range MergeScores([]DatedPerson{pa, pb, pc}, o) {
		if s.A == 1 && s.B == 2 {
			ab = s
		}
	}
	if ab.Score < 0.6 || ab.UsedA < 30 {
		t.Fatalf("halves of one drifting person: %+v", ab)
	}
	// Undated faces count as within the window of everything unless NoUndated.
	pu := dated(4, many(rng, unitRand(rng), 10, 0.3), make([]int64, 10), nil)
	pv := dated(5, many(rng, unitRand(rng), 10, 0.3), make([]int64, 10), func(i int) time.Time { return at(i) })
	o.Candidates.Floor = -1
	find := func(o MergeScoreOptions) MergeScore {
		for _, s := range MergeScores([]DatedPerson{pu, pv}, o) {
			return s
		}
		return MergeScore{}
	}
	if s := find(o); s.UsedA != 10 || s.UsedB != 10 {
		t.Fatalf("undated faces should take part: %+v", s)
	}
	o.NoUndated = true
	if s := find(o); s.UsedA != 0 || s.LeftA != 10 {
		t.Fatalf("undated faces should be left out: %+v", s)
	}
}

func TestPickMergesMarginCohesionAndEachPersonOnce(t *testing.T) {
	pairs := []MergeScore{
		{A: 1, B: 2, Score: 0.8, CohesionA: 0.8, CohesionB: 0.8, CohesionFacesA: 5, CohesionFacesB: 5},
		{A: 1, B: 3, Score: 0.78},
		{A: 4, B: 5, Score: 0.7, CohesionA: 0.9, CohesionB: 0.5, CohesionFacesA: 5, CohesionFacesB: 5},
		{A: 6, B: 7, Score: 0.7},
		{A: 6, B: 8, Score: 0.5},
	}
	if got := PickMerges(pairs, MergeLimits{MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: NoLimit, MinScore: 0.6}); len(got) != 3 || got[0].A != 1 || got[1].A != 4 {
		t.Fatalf("each person once: %+v", got)
	}
	// 1 has a runner up within the margin: both pairs of 1 are refused; 2 and 3 are exempt only if anchored.
	if got := PickMerges(pairs, MergeLimits{MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: NoLimit, MinScore: 0.6, Margin: 0.05}); len(got) != 2 || got[0].A != 4 || got[1].A != 6 {
		t.Fatalf("margin: %+v", got)
	}
	if got := PickMerges(pairs, MergeLimits{MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: NoLimit, MinScore: 0.6, Margin: 0.05, Anchored: map[int64]bool{1: true}}); len(got) == 0 || got[0].A != 1 {
		t.Fatalf("anchored side is exempt: %+v", got)
	}
	// 4 and 5: cross 0.7 is under 0.85 of the higher cohesion 0.9.
	if got := PickMerges(pairs, MergeLimits{MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: NoLimit, MinScore: 0.6, Cohesion: 0.85}); len(got) != 2 || got[1].A != 6 {
		t.Fatalf("cohesion: %+v", got)
	}
	if got := PickMerges(pairs, MergeLimits{MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: 1, MinScore: 0.6, Anchored: map[int64]bool{6: true, 7: true}}); len(got) != 1 {
		t.Fatalf("anchored pair and Max: %+v", got)
	}
}

func cosf(x float64) float64 { return math.Cos(x) }
func sinf(x float64) float64 { return math.Sin(x) }

func TestPickMergesZeroIsALimit(t *testing.T) {
	pairs := []MergeScore{{A: 1, B: 2, Score: 0.8, Shared: 1, PhotosA: 50, PhotosB: 50}, {A: 3, B: 4, Score: 0.7}}
	got := PickMerges(pairs, MergeLimits{MinScore: 0.6, MaxShared: 0, MaxSharedFrac: NoLimit, Max: NoLimit})
	if len(got) != 1 || got[0].A != 3 {
		t.Fatalf("no shared photo allowed: %+v", got)
	}
	got = PickMerges(pairs, MergeLimits{MinScore: 0.6, MaxShared: NoLimit, MaxSharedFrac: 0, Max: NoLimit})
	if len(got) != 1 || got[0].A != 3 {
		t.Fatalf("no share allowed: %+v", got)
	}
	if got = PickMerges(pairs, MergeLimits{MinScore: 0.6, MaxShared: NoLimit, MaxSharedFrac: NoLimit, Max: 0}); len(got) != 0 {
		t.Fatalf("no merge allowed: %+v", got)
	}
}

func TestIsSeed(t *testing.T) {
	for _, c := range []struct {
		byUser, sure bool
		held         int
		want         bool
	}{
		{true, false, 5000, true},
		{true, true, 5000, true},
		{false, true, SeedMaxFaces - 1, true},
		{false, true, SeedMaxFaces, false},
		{false, false, 3, false},
	} {
		if got := IsSeed(c.byUser, c.sure, c.held); got != c.want {
			t.Errorf("IsSeed(%v, %v, %d) = %v, want %v", c.byUser, c.sure, c.held, got, c.want)
		}
	}
}

func TestCapSeeds(t *testing.T) {
	user := func(i int) bool { return i%2 == 0 }
	if kept, capped := CapSeeds(10, 100, user); capped || len(kept) != 10 {
		t.Errorf("under the limit: kept %v capped %v", kept, capped)
	}
	// 5 guessed (odd) are all kept; 3 of the 5 user-placed fill the rest, evenly.
	kept, capped := CapSeeds(10, 8, user)
	if !capped || !slices.Equal(kept, []int{0, 1, 2, 3, 5, 6, 7, 9}) {
		t.Errorf("kept %v capped %v", kept, capped)
	}
	if again, _ := CapSeeds(10, 8, user); !slices.Equal(again, kept) {
		t.Error("the cap is not deterministic")
	}
	// Guessed seeds alone over the limit are thinned evenly too: the result never exceeds the limit.
	kept, capped = CapSeeds(10, 3, func(int) bool { return false })
	if !capped || !slices.Equal(kept, []int{0, 3, 6}) {
		t.Errorf("guessed seeds over the limit: kept %v capped %v", kept, capped)
	}
}

// splitSeeds runs SplitBySeeds with seeds giving the person and whether a user placed it, by index (absent: unassigned).
func splitSeeds(clusters [][]int, seeds map[int][2]int64) ([]SeedPlacement, [][]int, int) {
	return SplitBySeeds(clusters, func(i int) (int64, bool) { s := seeds[i]; return s[0], s[1] == 1 })
}

func TestSplitBySeeds(t *testing.T) {
	cl := [][]int{{0, 1, 2, 3, 4, 5}}
	for _, c := range []struct {
		name     string
		seeds    map[int][2]int64
		person   int64 // 0: no placement
		disagree int
	}{
		{"one user seed", map[int][2]int64{0: {1, 1}}, 1, 0},
		{"two user seeds, one person", map[int][2]int64{0: {1, 1}, 1: {1, 1}}, 1, 0},
		{"user seeds of two people", map[int][2]int64{0: {1, 1}, 1: {2, 1}}, 0, 1},
		{"user beats guessed", map[int][2]int64{0: {1, 1}, 1: {2, 0}, 2: {2, 0}}, 1, 0},
		{"guessed of one person", map[int][2]int64{0: {2, 0}, 1: {2, 0}}, 2, 0},
		{"guessed of two people", map[int][2]int64{0: {2, 0}, 1: {3, 0}}, 0, 1},
		{"no seeds", map[int][2]int64{}, 0, 0},
	} {
		placed, rest, disagree := splitSeeds(cl, c.seeds)
		if disagree != c.disagree {
			t.Errorf("%s: disagree %d, want %d", c.name, disagree, c.disagree)
		}
		if c.person == 0 {
			if len(placed) != 0 || len(rest) != 1 {
				t.Errorf("%s: placed %v rest %v", c.name, placed, rest)
			}
			continue
		}
		if len(placed) != 1 || placed[0].Person != c.person || len(rest) != 0 {
			t.Fatalf("%s: placed %v rest %v", c.name, placed, rest)
		}
		for _, s := range placed[0].Seeds {
			if c.seeds[s][0] != c.person {
				t.Errorf("%s: seed %d of person %d is scored for person %d", c.name, s, c.seeds[s][0], c.person)
			}
		}
	}
}
