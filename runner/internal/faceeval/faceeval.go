// Package faceeval measures how well a face model separates people on a
// labelled set: same-person versus different-person cosine distributions,
// top-1 nearest-neighbour accuracy, and the purity and fragmentation of the
// clustering used for unassigned faces.
package faceeval

import (
	"math"
	"sort"

	"github.com/frioux/photos/runner/internal/cluster"
)

// Item is one labelled face.
type Item struct {
	Label  string
	Source string
	Vec    []float32
}

// Dist summarises a distribution of cosine similarities.
type Dist struct {
	N      int     `json:"n"`
	Mean   float64 `json:"mean"`
	Std    float64 `json:"std"`
	Min    float64 `json:"min"`
	P5     float64 `json:"p5"`
	Median float64 `json:"median"`
	P95    float64 `json:"p95"`
	Max    float64 `json:"max"`
}

// Top1 is leave-one-out nearest-neighbour accuracy over faces whose person
// has at least one other face.
type Top1 struct {
	Correct  int     `json:"correct"`
	Total    int     `json:"total"`
	Accuracy float64 `json:"accuracy"`
}

// Clusters reports the clustering of all faces as the unassigned-faces job
// would do it.
type Clusters struct {
	Count int `json:"count"`
	// Clustered is how many faces landed in a cluster.
	Clustered int `json:"clustered"`
	// Purity is the share of clustered faces that belong to their cluster's
	// majority person; 1 means no cluster mixes people.
	Purity float64 `json:"purity"`
	// Fragmentation is the mean number of clusters a person's clustered
	// faces are spread over; 1 means nobody is split.
	Fragmentation float64 `json:"fragmentation"`
	// Unclustered is the share of all faces left in no cluster.
	Unclustered float64 `json:"unclustered"`
}

// Report is one model's results.
type Report struct {
	Model   string `json:"model"`
	Version string `json:"version"`
	People  int    `json:"people"`
	Faces   int    `json:"faces"`
	Same    Dist   `json:"same_person"`
	Diff    Dist   `json:"different_person"`
	// DPrime is the separation of the two distributions in standard
	// deviations; larger is better.
	DPrime float64 `json:"d_prime"`
	// Threshold is the similarity that best splits same from different
	// (maximising true-positive rate minus false-positive rate), with the
	// rates at that point.
	Threshold float64  `json:"best_threshold"`
	TPR       float64  `json:"tpr_at_threshold"`
	FPR       float64  `json:"fpr_at_threshold"`
	Top1      Top1     `json:"top1"`
	Clusters  Clusters `json:"clusters"`
}

const maxPairs = 5_000_000

// Evaluate computes a Report for the items. Clustering uses opts.
func Evaluate(model, version string, items []Item, opts cluster.Options) Report {
	r := Report{Model: model, Version: version, Faces: len(items)}
	people := map[string]int{}
	for _, it := range items {
		people[it.Label]++
	}
	r.People = len(people)

	n := len(items)
	pairs := n * (n - 1) / 2
	step := 1
	if pairs > maxPairs {
		step = (pairs + maxPairs - 1) / maxPairs
	}
	var same, diff []float64
	idx := 0
	for i := 0; i < n; i++ {
		for j := i + 1; j < n; j++ {
			idx++
			if idx%step != 0 {
				continue
			}
			s := float64(cluster.Dot(items[i].Vec, items[j].Vec))
			if items[i].Label == items[j].Label {
				same = append(same, s)
			} else {
				diff = append(diff, s)
			}
		}
	}
	r.Same, r.Diff = summarise(same), summarise(diff)
	if r.Same.N > 0 && r.Diff.N > 0 {
		v := (r.Same.Std*r.Same.Std + r.Diff.Std*r.Diff.Std) / 2
		if v > 0 {
			r.DPrime = (r.Same.Mean - r.Diff.Mean) / math.Sqrt(v)
		}
		r.Threshold, r.TPR, r.FPR = bestThreshold(same, diff)
	}

	vecs := make([][]float32, n)
	for i, it := range items {
		vecs[i] = it.Vec
	}
	for i, it := range items {
		if people[it.Label] < 2 {
			continue
		}
		nn := cluster.Nearest(it.Vec, vecs, 1, func(j int) bool { return j == i })
		r.Top1.Total++
		if len(nn) > 0 && items[nn[0].Index].Label == it.Label {
			r.Top1.Correct++
		}
	}
	if r.Top1.Total > 0 {
		r.Top1.Accuracy = float64(r.Top1.Correct) / float64(r.Top1.Total)
	}

	cl := cluster.Cluster(vecs, opts)
	r.Clusters.Count = len(cl)
	spread := map[string]map[int]bool{}
	majority := 0
	for ci, c := range cl {
		counts := map[string]int{}
		for _, m := range c {
			counts[items[m].Label]++
			if spread[items[m].Label] == nil {
				spread[items[m].Label] = map[int]bool{}
			}
			spread[items[m].Label][ci] = true
		}
		best := 0
		for _, v := range counts {
			best = max(best, v)
		}
		majority += best
		r.Clusters.Clustered += len(c)
	}
	if r.Clusters.Clustered > 0 {
		r.Clusters.Purity = float64(majority) / float64(r.Clusters.Clustered)
		total := 0
		for _, s := range spread {
			total += len(s)
		}
		r.Clusters.Fragmentation = float64(total) / float64(len(spread))
	}
	if n > 0 {
		r.Clusters.Unclustered = float64(n-r.Clusters.Clustered) / float64(n)
	}
	return r
}

func summarise(v []float64) Dist {
	d := Dist{N: len(v)}
	if len(v) == 0 {
		return d
	}
	sort.Float64s(v)
	var sum float64
	for _, x := range v {
		sum += x
	}
	d.Mean = sum / float64(len(v))
	var ss float64
	for _, x := range v {
		ss += (x - d.Mean) * (x - d.Mean)
	}
	d.Std = math.Sqrt(ss / float64(len(v)))
	q := func(p float64) float64 { return v[int(p*float64(len(v)-1)+0.5)] }
	d.Min, d.P5, d.Median, d.P95, d.Max = v[0], q(0.05), q(0.5), q(0.95), v[len(v)-1]
	return d
}

// bestThreshold sweeps similarity thresholds for the one maximising TPR-FPR.
func bestThreshold(same, diff []float64) (thr, tpr, fpr float64) {
	// same and diff are sorted ascending by summarise.
	cands := append(append([]float64{}, same...), diff...)
	sort.Float64s(cands)
	bestJ := math.Inf(-1)
	step := max(1, len(cands)/2000)
	for i := 0; i < len(cands); i += step {
		t := cands[i]
		tp := float64(len(same)-sort.SearchFloat64s(same, t)) / float64(len(same))
		fp := float64(len(diff)-sort.SearchFloat64s(diff, t)) / float64(len(diff))
		if tp-fp > bestJ {
			bestJ, thr, tpr, fpr = tp-fp, t, tp, fp
		}
	}
	return
}
