package audit

import (
	"sort"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

const (
	// minDated is how many faces with a trustworthy date a person needs to be compared.
	minDated = 20
	// near is how far apart two faces' dates may be for them to be counterparts.
	near = 365 * 24 * time.Hour
	// sampleFaces caps the faces of the smaller person that are scored exactly; a bigger person is sampled by a hash of the face ids.
	sampleFaces = 400
	// best is how many of the other person's best matches a face's score averages (as cluster.Similarities does).
	best = 3
)

// AlikeSection is the pairs of people who look most alike. The score of S, the person with fewer faces, against T is
// cluster.Similarities' idea: for each face of S the mean of its best three cosines to faces of T, and the mean of
// that over the faces of S.
type AlikeSection struct {
	MinDatedFaces int        `json:"min_faces_with_trusted_date"`
	Pairs         []AlikeRow `json:"pairs"`
}

// AlikeRow is one pair of people, scored twice.
type AlikeRow struct {
	A      int64 `json:"person_a"`
	B      int64 `json:"person_b"`
	ANamed bool  `json:"a_named"`
	BNamed bool  `json:"b_named"`
	// Smaller is the one of the two with fewer faces, whose faces were scored against the other's.
	Smaller int64 `json:"smaller"`
	// Candidate is the cheap score (cluster.Similarities) that put the pair on the list.
	Candidate float64 `json:"candidate_score"`
	// ScoredFaces is how many faces of the smaller person were scored (a sample, for a big person).
	ScoredFaces int `json:"scored_faces"`
	// All is the score against all of the other person's faces.
	All float64 `json:"score_all"`
	// Near is the score against only the other person's faces dated within 12 months of the face, over the
	// faces that have such counterparts; WithCounterparts is how many do. AllSameFaces is All over just those faces.
	Near             float64 `json:"score_within_12_months"`
	AllSameFaces     float64 `json:"score_all_over_the_same_faces"`
	WithCounterparts int     `json:"faces_with_counterparts"`
	SharedPhotos     int     `json:"shared_photos"`
}

func alike(in Input, shared map[pairKey]int, o Options) AlikeSection {
	s := AlikeSection{MinDatedFaces: minDated, Pairs: []AlikeRow{}}
	byPerson := map[int64][]*mirror.Face{}
	dated := map[int64]int{}
	for i := range in.Faces {
		f := &in.Faces[i]
		if f.Person == 0 {
			continue
		}
		byPerson[f.Person] = append(byPerson[f.Person], f)
		if f.DateTrusted() {
			dated[f.Person]++
		}
	}
	var people []cluster.Person
	ids := make([]int64, 0, len(byPerson))
	for id := range byPerson {
		if dated[id] >= minDated {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		p := cluster.Person{ID: id}
		for _, f := range byPerson[id] {
			p.IDs = append(p.IDs, f.ID)
			p.Vecs = append(p.Vecs, f.Vec)
		}
		people = append(people, p)
	}
	// A cheap first choice of pairs, wide: the exact score is computed for the best few only.
	cheap := cluster.Similarities(people, cluster.SimOptions{MinFaces: minDated, Floor: 0.2, PerPerson: 30, Workers: o.Workers})
	cheap = cheap[:min(len(cheap), max(5*o.Top, 200))]
	rows := make([]AlikeRow, len(cheap))
	var wg sync.WaitGroup
	var mu sync.Mutex
	next := 0
	for w := 0; w < o.Workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				k := next
				next++
				mu.Unlock()
				if k >= len(cheap) {
					return
				}
				c := cheap[k]
				rows[k] = scorePair(byPerson[c.A], byPerson[c.B], c.A, c.B)
				rows[k].Candidate = float64(c.Score)
			}
		}()
	}
	wg.Wait()
	for k := range rows {
		a, b := rows[k].A, rows[k].B
		rows[k].ANamed, rows[k].BNamed = in.People[a].Named, in.People[b].Named
		rows[k].SharedPhotos = shared[keyOf(a, b)]
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].All != rows[j].All {
			return rows[i].All > rows[j].All
		}
		if rows[i].A != rows[j].A {
			return rows[i].A < rows[j].A
		}
		return rows[i].B < rows[j].B
	})
	s.Pairs = rows[:min(len(rows), o.Top)]
	return s
}

// scorePair scores the person with fewer faces against the other's (the lower id when they are as big).
func scorePair(fa, fb []*mirror.Face, a, b int64) AlikeRow {
	row := AlikeRow{A: a, B: b}
	if len(fa) > len(fb) || len(fa) == len(fb) && a > b {
		fa, fb = fb, fa
		row.Smaller = b
	} else {
		row.Smaller = a
	}
	// A sample of the smaller person's faces, spread by a hash of the face id, so not biased to the first photos.
	sample := append([]*mirror.Face(nil), fa...)
	sort.Slice(sample, func(i, j int) bool { return mix64(uint64(sample[i].ID)) < mix64(uint64(sample[j].ID)) })
	sample = sample[:min(len(sample), sampleFaces)]
	row.ScoredFaces = len(sample)
	// The other person's trusted faces in date order, for the window of a face.
	var timed []*mirror.Face
	for _, f := range fb {
		if f.DateTrusted() {
			timed = append(timed, f)
		}
	}
	sort.Slice(timed, func(i, j int) bool { return timed[i].Taken.Before(timed[j].Taken) })

	var sumAll, sumNear, sumSame float64
	for _, s := range sample {
		all := bestMean(s.Vec, fb)
		sumAll += all
		if !s.DateTrusted() {
			continue
		}
		lo := sort.Search(len(timed), func(i int) bool { return !timed[i].Taken.Before(s.Taken.Add(-near)) })
		hi := sort.Search(len(timed), func(i int) bool { return timed[i].Taken.After(s.Taken.Add(near)) })
		if lo >= hi {
			continue
		}
		row.WithCounterparts++
		sumNear += bestMean(s.Vec, timed[lo:hi])
		sumSame += all
	}
	if len(sample) > 0 {
		row.All = sumAll / float64(len(sample))
	}
	if row.WithCounterparts > 0 {
		row.Near = sumNear / float64(row.WithCounterparts)
		row.AllSameFaces = sumSame / float64(row.WithCounterparts)
	}
	return row
}

// bestMean is the mean of the best (up to three) cosines of v to the faces given, 0 for none.
func bestMean(v []float32, to []*mirror.Face) float64 {
	var top [best]float32
	n := 0
	for _, f := range to {
		d := cluster.Dot(v, f.Vec)
		if n < best {
			top[n] = d
			n++
		} else if d <= top[best-1] {
			continue
		} else {
			top[best-1] = d
		}
		for j := n - 1; j > 0 && top[j-1] < top[j]; j-- {
			top[j-1], top[j] = top[j], top[j-1]
		}
	}
	if n == 0 {
		return 0
	}
	var sum float64
	for _, d := range top[:n] {
		sum += float64(d)
	}
	return sum / float64(n)
}
