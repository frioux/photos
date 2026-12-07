package cluster

import (
	"math"
	"math/rand"
	"os"
	"sort"
	"sync/atomic"
	"testing"
	"time"
)

func unitRand(rng *rand.Rand) []float32 {
	v := make([]float32, 512)
	var s float64
	for i := range v {
		v[i] = float32(rng.NormFloat64())
		s += float64(v[i] * v[i])
	}
	for i := range v {
		v[i] /= float32(math.Sqrt(s))
	}
	return v
}

func normalize(v []float32) []float32 {
	var s float64
	for _, x := range v {
		s += float64(x * x)
	}
	for i := range v {
		v[i] /= float32(math.Sqrt(s))
	}
	return v
}

// ager makes the faces of one person across the years: the identity turns through 2.6 radians from
// the baby to the teenager (they look nothing alike), plus noise; two faces of the same age have cosine
// about 0.7.
type ager struct{ id, drift []float32 }

func newAger(rng *rand.Rand) ager {
	id := unitRand(rng)
	d := unitRand(rng)
	// make the drift direction orthogonal to the identity
	dot := Dot(id, d)
	for i := range d {
		d[i] -= dot * id[i]
	}
	return ager{id, normalize(d)}
}

func (a ager) face(rng *rand.Rand, t float64) []float32 {
	v := make([]float32, 512)
	c, s := float32(math.Cos(2.6*t)), float32(math.Sin(2.6*t))
	for i := range v {
		v[i] = c*a.id[i] + s*a.drift[i] + float32(0.6*rng.NormFloat64()/math.Sqrt(512))
	}
	return normalize(v)
}

func (a ager) person(rng *rand.Rand, id int64, first int64, n int, from, to float64) Person {
	p := Person{ID: id}
	for i := 0; i < n; i++ {
		t := from + (to-from)*float64(i)/float64(max(n-1, 1))
		p.IDs = append(p.IDs, first+int64(i))
		p.Vecs = append(p.Vecs, a.face(rng, t))
	}
	return p
}

func centroidCos(a, b Person) float32 {
	mean := func(p Person) []float32 {
		m := make([]float32, 512)
		for _, v := range p.Vecs {
			for i, x := range v {
				m[i] += x
			}
		}
		return normalize(m)
	}
	return Dot(mean(a), mean(b))
}

func TestSimilarityHoldsForAPersonAcrossTheYears(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	child, stranger := newAger(rng), newAger(rng)
	whole := child.person(rng, 1, 1000, 120, 0, 1)        // from baby to teenager
	fragment := child.person(rng, 2, 2000, 12, 0.0, 0.15) // the first years, found on their own
	young := child.person(rng, 3, 3000, 30, 0, 0.25)
	old := child.person(rng, 4, 4000, 30, 0.75, 1)
	other := stranger.person(rng, 5, 5000, 60, 0, 1)
	pairs := Similarities([]Person{whole, fragment, young, old, other}, SimOptions{Floor: 0.01})
	score := map[[2]int64]PairScore{}
	for _, p := range pairs {
		score[[2]int64{p.A, p.B}] = p
	}
	frag := score[[2]int64{1, 2}]
	if frag.Score < 0.55 {
		t.Errorf("a fragment of a person scores %.2f against the whole person", frag.Score)
	}
	if c := centroidCos(whole, fragment); frag.Score < c+0.2 {
		t.Errorf("the score %.2f is not clearly better than the centroids' cosine %.2f", frag.Score, c)
	}
	for _, p := range []int64{1, 2, 3, 4} {
		if s, ok := score[[2]int64{p, 5}]; ok && s.Score > 0.3 {
			t.Errorf("person %d against a stranger: %.2f", p, s.Score)
		}
	}
	// Baby and teenager of the same person look nothing alike; the stretch between them is what ties them.
	if yo := score[[2]int64{3, 4}]; yo.Score > 0.35 {
		t.Errorf("baby against teenager, nothing in between: %.2f", yo.Score)
	}
	t.Logf("fragment %.2f (centroids %.2f), young/old %.2f", frag.Score, centroidCos(whole, fragment), score[[2]int64{3, 4}].Score)
	if frag.A != 1 || frag.B != 2 || len(frag.FacesA) == 0 || len(frag.FacesA) > 8 || len(frag.FacesB) == 0 || len(frag.FacesB) > 8 {
		t.Fatalf("%+v", frag)
	}
	member := func(ids []int64, from, to int64) bool {
		for _, id := range ids {
			if id < from || id >= to {
				return false
			}
		}
		return true
	}
	if !member(frag.FacesA, 1000, 1120) || !member(frag.FacesB, 2000, 2012) {
		t.Errorf("representative faces belong to the wrong person: %v %v", frag.FacesA, frag.FacesB)
	}
}

func TestSimilarityLeavesOutTinyPeopleAndKeepsTheBestPairs(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	base := newAger(rng)
	var people []Person
	for i := 0; i < 30; i++ { // thirty lookalikes
		people = append(people, base.person(rng, int64(i+1), int64(i*100+1), 10, 0, 0.1))
	}
	people = append(people, Person{ID: 99, IDs: []int64{9001, 9002}, Vecs: [][]float32{base.face(rng, 0), base.face(rng, 0)}})
	pairs := Similarities(people, SimOptions{Floor: 0.01, PerPerson: 3})
	count := map[int64]int{}
	for _, p := range pairs {
		if p.A == 99 || p.B == 99 {
			t.Fatal("a person with two faces was scored")
		}
		if p.A >= p.B {
			t.Fatalf("pair not ordered: %+v", p)
		}
		count[p.A]++
		count[p.B]++
	}
	if len(pairs) == 0 || len(pairs) > 30*3 {
		t.Fatalf("%d pairs", len(pairs))
	}
	for i := 1; i < len(pairs); i++ {
		if pairs[i].Score > pairs[i-1].Score {
			t.Fatal("not best first")
		}
	}
}

// RUNNER_SIM_SCALE=1 go test -run SimilarityAtScale -v ./internal/cluster
func TestSimilarityAtScale(t *testing.T) {
	if os.Getenv("RUNNER_SIM_SCALE") == "" {
		t.Skip("set RUNNER_SIM_SCALE=1 to time 1,000 people and 120,000 faces")
	}
	rng := rand.New(rand.NewSource(3))
	var people []Person
	var next int64 = 1
	truth := map[int64]int{} // fragments of a person: [id] -> the person they were cut from
	for i := 0; i < 1000; i++ {
		a := newAger(rng)
		n := 120
		p := a.person(rng, int64(i+1), next, n, 0, 1)
		next += int64(n)
		if i%10 == 0 { // every tenth person is also known as a second, shorter group
			q := a.person(rng, int64(10_000+i), next, 20, 0.4, 0.6)
			next += 20
			truth[q.ID] = i + 1
			people = append(people, q)
		}
		people = append(people, p)
	}
	faces := 0
	for _, p := range people {
		faces += len(p.IDs)
	}
	t0 := time.Now()
	pairs := Similarities(people, SimOptions{})
	took := time.Since(t0)
	found := 0
	for _, p := range pairs {
		if truth[p.B] == int(p.A) || truth[p.A] == int(p.B) {
			found++
		}
	}
	t.Logf("%d people, %d faces: %d pairs kept in %s; %d of %d fragments found their person", len(people), faces, len(pairs), took.Round(time.Millisecond), found, len(truth))
	if found < len(truth)*9/10 {
		t.Errorf("only %d of %d fragments found", found, len(truth))
	}
	// The worst case for the cost: a thousand people who all look alike, so that every pair is a candidate.
	base := newAger(rng)
	var alike []Person
	for i := 0; i < 1000; i++ {
		alike = append(alike, base.person(rng, int64(i+1), int64(i*120+1), 120, 0, 0.05))
	}
	t0 = time.Now()
	pairs = Similarities(alike, SimOptions{})
	t.Logf("1000 lookalike people, 120,000 faces: %d pairs kept in %s", len(pairs), time.Since(t0).Round(time.Millisecond))
}

func BenchmarkSimilarity200People(b *testing.B) {
	rng := rand.New(rand.NewSource(4))
	var people []Person
	var next int64 = 1
	for i := 0; i < 200; i++ {
		a := newAger(rng)
		people = append(people, a.person(rng, int64(i+1), next, 120, 0, 1))
		next += 120
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		Similarities(people, SimOptions{})
	}
}

func TestSimilaritiesStoppedBeforeOrDuringThePassesReturnsNothingAndDoesNotPanic(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	var people []Person
	var next int64 = 1
	for i := 0; i < 30; i++ {
		people = append(people, newAger(rng).person(rng, int64(i+1), next, 20, 0, 1))
		next += 20
	}
	// Stop fires at once (no row of the cheap pass is made), after a few checks (some rows are) and late
	// (the cheap pass is whole, the full one is not).
	for _, after := range []int{0, 1, 10, 100, 400} {
		var calls atomic.Int64
		stop := func() bool { return calls.Add(1) > int64(after) }
		if got := Similarities(people, SimOptions{Workers: 2, Stop: stop}); got != nil {
			t.Errorf("stop after %d checks: %d pairs returned", after, len(got))
		}
	}
}

func TestDotAgreesWithTheSimpleSumAndTreatsLengthsAlike(t *testing.T) {
	rng := rand.New(rand.NewSource(4))
	for _, n := range []int{0, 1, 3, 4, 5, 512} {
		a, b := make([]float32, n), make([]float32, n)
		var want float64
		for i := range a {
			a[i], b[i] = float32(rng.NormFloat64()), float32(rng.NormFloat64())
			want += float64(a[i]) * float64(b[i])
		}
		if got := float64(Dot(a, b)); math.Abs(got-want) > 1e-3*(1+math.Abs(want)) {
			t.Errorf("n=%d: Dot %v, sum %v", n, got, want)
		}
	}
	a := []float32{1, 2, 3}
	if got := Dot(a, []float32{1, 1, 1, 100}); got != 6 {
		t.Errorf("a longer b: %v, want 6", got)
	}
	func() {
		defer func() {
			if recover() == nil {
				t.Error("a shorter b did not panic")
			}
		}()
		Dot(a, make([]float32, 1, 10)) // spare capacity does not hide it
	}()
}

// candidatePairsAll is how the candidates were chosen when every pair of every person was held and sorted.
func candidatePairsAll(coarse [][]float32, n, candidates int, reach float32) map[[2]int]bool {
	type cand struct {
		j int
		c float32
	}
	want := map[[2]int]bool{}
	per := make([][]cand, n)
	for i := 0; i < n; i++ {
		for j := i + 1; j < n; j++ {
			c := coarse[i][j-i-1]
			per[i] = append(per[i], cand{j, c})
			per[j] = append(per[j], cand{i, c})
		}
	}
	for i := range per {
		sort.Slice(per[i], func(a, b int) bool { return per[i][a].c > per[i][b].c })
		for k, c := range per[i] {
			if k >= candidates && (c.c < reach || k >= 4*candidates) {
				break
			}
			want[[2]int{min(i, c.j), max(i, c.j)}] = true
		}
	}
	return want
}

func TestCandidatePairsMatchTheOneThatHeldEveryPair(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	for _, n := range []int{2, 3, 10, 40, 120} {
		coarse := make([][]float32, n)
		for i := range coarse {
			coarse[i] = make([]float32, n-i-1)
			for j := range coarse[i] {
				coarse[i][j] = float32(rng.Float64())
			}
		}
		for _, c := range []int{1, 3, 24} {
			for _, reach := range []float32{-1, 0.5, 0.9, 2} {
				got, want := candidatePairs(coarse, n, c, reach), candidatePairsAll(coarse, n, c, reach)
				if len(got) != len(want) {
					t.Fatalf("n=%d candidates=%d reach=%v: %d pairs, want %d", n, c, reach, len(got), len(want))
				}
				for p := range want {
					if !got[p] {
						t.Fatalf("n=%d candidates=%d reach=%v: missing %v", n, c, reach, p)
					}
				}
			}
		}
	}
}
