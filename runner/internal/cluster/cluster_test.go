package cluster

import (
	"math"
	"math/rand"
	"reflect"
	"testing"
)

func unit(v []float32) []float32 {
	var s float64
	for _, x := range v {
		s += float64(x) * float64(x)
	}
	n := float32(math.Sqrt(s))
	o := make([]float32, len(v))
	for i := range v {
		o[i] = v[i] / n
	}
	return o
}

// blobs makes n noisy unit vectors around each of the given centres.
func blobs(r *rand.Rand, dim, per int, noise float64, centres ...[]float32) ([][]float32, []int) {
	var vecs [][]float32
	var label []int
	for c, ctr := range centres {
		for i := 0; i < per; i++ {
			v := make([]float32, dim)
			for d := range v {
				v[d] = ctr[d] + float32(r.NormFloat64()*noise)
			}
			vecs = append(vecs, unit(v))
			label = append(label, c)
		}
	}
	return vecs, label
}

func axis(dim, i int) []float32 {
	v := make([]float32, dim)
	v[i] = 1
	return v
}

func TestNearestOrderAndTies(t *testing.T) {
	corpus := [][]float32{{1, 0}, {0, 1}, {1, 0}, unit([]float32{1, 1})}
	got := Nearest([]float32{1, 0}, corpus, 3, nil)
	want := []int{0, 2, 3}
	for i, w := range want {
		if got[i].Index != w {
			t.Fatalf("got %v", got)
		}
	}
	got = Nearest([]float32{1, 0}, corpus, 2, func(i int) bool { return i == 0 })
	if got[0].Index != 2 || got[1].Index != 3 {
		t.Fatalf("skip: %v", got)
	}
	if Nearest([]float32{1, 0}, corpus, 0, nil) != nil {
		t.Fatal("k=0")
	}
	if len(Nearest([]float32{1, 0}, corpus, 10, nil)) != 4 {
		t.Fatal("k beyond corpus")
	}
}

func TestAssign(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	vecs, label := blobs(r, 16, 8, 0.05, axis(16, 0), axis(16, 1))
	var as []Assigned
	for i, v := range vecs {
		as = append(as, Assigned{Vec: v, Person: int64(label[i] + 1)})
	}
	q := axis(16, 1)
	q[0] = 0.05
	q = unit(q)
	p, sim, ok := NewIndex(as).assign(q, AssignOptions{}, nil)
	if !ok || p != 2 || sim < 0.9 {
		t.Fatalf("got %d %v %v", p, sim, ok)
	}
	// Rejected people are never proposed, even if nearest.
	if p, _, ok := NewIndex(as).assign(q, AssignOptions{Rejected: map[int64]bool{2: true}}, nil); ok && p == 2 {
		t.Fatal("proposed rejected person")
	}
	// Below the similarity threshold: no proposal.
	if _, _, ok := NewIndex(as).assign(axis(16, 5), AssignOptions{}, nil); ok {
		t.Fatal("assigned an unrelated face")
	}
	// Neighbours that disagree: a face midway between the two people.
	mid := make([]float32, 16)
	mid[0], mid[1] = 1, 1
	mid = unit(mid)
	if _, _, ok := NewIndex(as).assign(mid, AssignOptions{MinSim: 0.3}, nil); ok {
		t.Fatal("assigned despite disagreement")
	}
	if _, _, ok := NewIndex(nil).assign(q, AssignOptions{}, nil); ok {
		t.Fatal("assigned with nothing to match")
	}
}

func TestAssignFewerThanK(t *testing.T) {
	as := []Assigned{{Vec: axis(4, 0), Person: 7}, {Vec: axis(4, 0), Person: 7}}
	if p, _, ok := NewIndex(as).assign(axis(4, 0), AssignOptions{}, nil); !ok || p != 7 {
		t.Fatal("two agreeing faces should assign")
	}
}

func TestClusterSeparatesPeopleAndDropsSmall(t *testing.T) {
	r := rand.New(rand.NewSource(7))
	vecs, label := blobs(r, 32, 12, 0.06, axis(32, 0), axis(32, 1), axis(32, 2))
	// Three stragglers of a fourth identity: below MinSize.
	extra, _ := blobs(r, 32, 3, 0.06, axis(32, 3))
	vecs = append(vecs, extra...)
	cl := Cluster(vecs, Options{})
	if len(cl) != 3 {
		t.Fatalf("want 3 clusters, got %d: %v", len(cl), cl)
	}
	for _, c := range cl {
		for _, m := range c {
			if m >= len(label) || label[m] != label[c[0]] {
				t.Fatalf("impure cluster %v", c)
			}
		}
		if len(c) != 12 {
			t.Fatalf("cluster size %d", len(c))
		}
	}
}

func TestClusterDeterministicAndOrdered(t *testing.T) {
	r := rand.New(rand.NewSource(3))
	vecs, _ := blobs(r, 16, 6, 0.05, axis(16, 4), axis(16, 5))
	a, b := Cluster(vecs, Options{}), Cluster(vecs, Options{})
	if !reflect.DeepEqual(a, b) || len(a) != 2 || a[0][0] != 0 {
		t.Fatalf("%v %v", a, b)
	}
	for _, c := range a {
		for i := 1; i < len(c); i++ {
			if c[i] <= c[i-1] {
				t.Fatalf("unsorted %v", c)
			}
		}
	}
	if got := Cluster(nil, Options{}); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestClusterMutualKStopsChaining(t *testing.T) {
	// One bridging vector between two tight groups must not merge them when
	// the groups are bigger than K.
	r := rand.New(rand.NewSource(11))
	vecs, _ := blobs(r, 8, 15, 0.03, axis(8, 0), axis(8, 1))
	bridge := make([]float32, 8)
	bridge[0], bridge[1] = 1, 1
	vecs = append(vecs, unit(bridge))
	cl := Cluster(vecs, Options{K: 5, MaxDist: 0.75})
	if len(cl) != 2 {
		t.Fatalf("want 2 clusters, got %d", len(cl))
	}
}

func TestAssignLeavesOutTheFaceItself(t *testing.T) {
	a := axis(4, 0)
	as := []Assigned{{ID: 1, Vec: a, Person: 7}, {ID: 2, Vec: axis(4, 1), Person: 7}}
	if p, _, ok := NewIndex(as).assign(a, AssignOptions{}, nil); !ok || p != 7 {
		t.Fatal("without Self the face finds itself")
	}
	if _, _, ok := NewIndex(as).assign(a, AssignOptions{Self: 1}, nil); ok {
		t.Fatal("a face was matched to itself")
	}
}

func TestClusterStops(t *testing.T) {
	r := rand.New(rand.NewSource(7))
	vecs, _ := blobs(r, 32, 12, 0.06, axis(32, 0), axis(32, 1))
	if got := Cluster(vecs, Options{Stop: func() bool { return true }}); got != nil {
		t.Fatalf("a stopped pass returned %v", got)
	}
}
