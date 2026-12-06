package faceeval

import (
	"math"
	"math/rand"
	"testing"

	"github.com/frioux/photos/runner/internal/cluster"
)

func vec(r *rand.Rand, centre int, noise float64) []float32 {
	v := make([]float32, 16)
	v[centre] = 1
	var s float64
	for i := range v {
		v[i] += float32(r.NormFloat64() * noise)
		s += float64(v[i]) * float64(v[i])
	}
	for i := range v {
		v[i] /= float32(math.Sqrt(s))
	}
	return v
}

func TestEvaluateSeparatedPeople(t *testing.T) {
	r := rand.New(rand.NewSource(5))
	var items []Item
	for p, name := range []string{"a", "b", "c"} {
		for i := 0; i < 8; i++ {
			items = append(items, Item{Label: name, Vec: vec(r, p, 0.05)})
		}
	}
	items = append(items, Item{Label: "loner", Vec: vec(r, 9, 0.05)})
	rep := Evaluate("m", "v", items, cluster.Options{MinSize: 5})
	if rep.People != 4 || rep.Faces != 25 {
		t.Fatalf("%+v", rep)
	}
	if rep.Same.Mean < 0.9 || rep.Diff.Mean > 0.2 || rep.DPrime < 5 {
		t.Fatalf("%+v %+v %v", rep.Same, rep.Diff, rep.DPrime)
	}
	if rep.Top1.Total != 24 || rep.Top1.Correct != 24 || rep.Top1.Accuracy != 1 {
		t.Fatalf("top1 %+v", rep.Top1)
	}
	if rep.TPR != 1 || rep.FPR != 0 {
		t.Fatalf("threshold %v tpr %v fpr %v", rep.Threshold, rep.TPR, rep.FPR)
	}
	c := rep.Clusters
	if c.Count != 3 || c.Clustered != 24 || c.Purity != 1 || c.Fragmentation != 1 || math.Abs(c.Unclustered-1.0/25) > 1e-9 {
		t.Fatalf("clusters %+v", c)
	}
}

func TestEvaluateMixedPeopleLowersPurity(t *testing.T) {
	r := rand.New(rand.NewSource(6))
	var items []Item
	// Two people with the same embedding centre: indistinguishable.
	for i := 0; i < 6; i++ {
		items = append(items, Item{Label: "x", Vec: vec(r, 0, 0.05)}, Item{Label: "y", Vec: vec(r, 0, 0.05)})
	}
	rep := Evaluate("m", "v", items, cluster.Options{MinSize: 5})
	if rep.Clusters.Purity > 0.6 || rep.DPrime > 1 {
		t.Fatalf("%+v dprime %v", rep.Clusters, rep.DPrime)
	}
}

func TestEvaluateTiny(t *testing.T) {
	rep := Evaluate("m", "v", nil, cluster.Options{})
	if rep.Faces != 0 || rep.Top1.Total != 0 {
		t.Fatal(rep)
	}
	rep = Evaluate("m", "v", []Item{{Label: "a", Vec: []float32{1, 0}}}, cluster.Options{})
	if rep.Same.N != 0 || rep.Clusters.Unclustered != 1 {
		t.Fatalf("%+v", rep)
	}
}
