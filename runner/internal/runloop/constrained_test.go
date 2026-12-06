package runloop

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
)

// axes is the unit vector with the given weights on the first axes, and a little noise (distinct per seed) so that
// faces made alike are not identical.
func axes(seed int, w ...float64) []float32 {
	v := make([]float32, 512)
	for i, x := range w {
		v[i] = float32(x)
	}
	v[300+seed%200] += 0.02 * float32(1+seed%7)
	var s float64
	for _, x := range v {
		s += float64(x * x)
	}
	for i := range v {
		v[i] /= float32(math.Sqrt(s))
	}
	return v
}

func day(y int, m time.Month) time.Time { return time.Date(y, m, 1, 12, 0, 0, 0, time.UTC) }

// rules are the defaults of the command line.
func rules(c Config) Config {
	c.Window, c.DupSim = cluster.DefaultWindow, cluster.DefaultDupSim
	c.ClusterK, c.ClusterMinSim = cluster.DefaultClusterK, cluster.DefaultClusterMinSim
	return c
}

func TestTwoFacesOfOnePhotoDoNotBothGoToOnePerson(t *testing.T) {
	for _, dup := range []float32{cluster.DefaultDupSim, 0} {
		fw := newFake(t)
		fw.addPerson(1)
		for i := 0; i < 6; i++ {
			fw.addFace(100+int64(i), 1, "user", vec(0, i))
		}
		fw.addFacesPhoto(1)
		// Both faces of the new photo look like person 1, the first more than the second, and not like each other.
		better, worse := axes(0, 0.9, 0.436), axes(1, 0.7, -0.714)
		det := &fakeDet{per: 2, vecs: func(n int) []float32 { return [][]float32{better, worse}[n] }}
		cfg := rules(Config{Kinds: []string{"faces"}, StopAfter: 1, Batch: 1, ClusterAfter: 1000})
		cfg.DupSim = dup
		g := newRig(t, fw, det, cfg)
		if err := g.run(); err != nil {
			t.Fatal(err)
		}
		var placed, left int
		for _, f := range fw.liveFaces() {
			if f.photo != 1 {
				continue
			}
			if f.person == 0 {
				left++
				if f.vec[1] > 0 {
					t.Errorf("dup-sim %v: the better face was left", dup)
				}
				continue
			}
			placed++
		}
		if dup > 0 && (placed != 1 || left != 1) {
			t.Errorf("with the same-photo rule: %d placed, %d left; want one of each", placed, left)
		}
		if dup == 0 && placed != 2 {
			t.Errorf("without the rule both faces are placed as before: %d placed", placed)
		}
	}
}

// The date of a face the runner has just stored comes with the next PullFaces (the Worker sends a photo's date with
// each of its faces), which afterBatch does before it assigns, so new faces are placed by faces of their own time.
func TestANewFaceIsNotPlacedByFacesYearsAwayButAnUndatedOneIs(t *testing.T) {
	fw := newFake(t)
	fw.addPerson(1)
	for i := 0; i < 6; i++ {
		fw.addFace(100+int64(i), 1, "user", vec(0, i))
		fw.setTaken(100+int64(i), day(2015, time.June))
	}
	for id, when := range map[int64]time.Time{1: day(2020, time.June), 3: day(2015, time.September)} {
		fw.addFacesPhoto(id)
		fw.setTaken(id, when)
	}
	fw.addFacesPhoto(2) // no date
	det := &fakeDet{per: 1, dir: func(int) int { return 0 }}
	g := newRig(t, fw, det, rules(Config{Kinds: []string{"faces"}, StopAfter: 3, Batch: 1, ClusterAfter: 1000}))
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	person := map[int64]int64{}
	for _, f := range fw.liveFaces() {
		person[f.photo] = f.person
	}
	if person[1] != 0 {
		t.Errorf("a face of 2020 was placed by faces of 2015: person %d", person[1])
	}
	if person[2] != 1 || person[3] != 1 {
		t.Errorf("an undated face and one of 2015 should be placed: %v", person)
	}
	if mf, ok := g.r.mir.Get(fw.faceOfPhoto(1)); !ok || !mf.DateTrusted() {
		t.Errorf("the mirror holds no date for the new face: %+v", mf)
	}
}

func (f *fakeWorker) faceOfPhoto(photo int64) int64 {
	for _, fc := range f.liveFaces() {
		if fc.photo == photo {
			return fc.id
		}
	}
	return 0
}

// Two people who look alike are in the same photos, one face each: clustering must not make one group of them.
func TestClusteringKeepsTwoPeopleWhoShareAPhotoApart(t *testing.T) {
	for _, dup := range []float32{cluster.DefaultDupSim, 0} {
		fw := newFake(t)
		for p := int64(1); p <= 8; p++ {
			fw.addFace(p, 0, "", axes(int(p), 1))               // one of them
			fw.addFace(p, 0, "", axes(10+int(p), 0.58, 0.8146)) // the other, a little like the first
		}
		cfg := rules(Config{Kinds: []string{"faces"}})
		cfg.DupSim = dup
		g := directRig(t, fw)
		g.r.cfg = cfg
		ctx := context.Background()
		if err := g.r.syncMirror(ctx); err != nil {
			t.Fatal(err)
		}
		if err := g.r.clusterUnassigned(ctx); err != nil {
			t.Fatal(err)
		}
		calls := fw.callsOf("Clusters")
		if len(calls) != 1 {
			t.Fatalf("%d Clusters calls", len(calls))
		}
		var sizes []int
		for _, g := range calls[0].args["groups"].([]any) {
			sizes = append(sizes, len(g.([]any)))
		}
		if dup > 0 && !(len(sizes) == 2 && sizes[0] == 8 && sizes[1] == 8) {
			t.Errorf("with the same-photo rule: groups %v, want two of 8", sizes)
		}
		if dup == 0 && !(len(sizes) == 1 && sizes[0] == 16) {
			t.Errorf("without the rule: groups %v, want one of 16", sizes)
		}
	}
}

// Two groups that look alike but have a face each in the same eight photos are two people, who happen to look alike,
// and are not proposed for a merge.
func TestGroupsThatShareManyPhotosAreNotProposedForAMerge(t *testing.T) {
	for _, dup := range []float32{cluster.DefaultDupSim, 0} {
		fw := newFake(t)
		fw.addPerson(1)
		fw.addPerson(2)
		for p := int64(1); p <= 8; p++ {
			// In each photo the two faces differ along an axis of their own, so they look unlike each other there
			// (0.47), but like the other person's faces of other photos (0.73).
			a, b := make([]float64, 20), make([]float64, 20)
			a[0], b[0] = 1, 1
			a[10+p], b[10+p] = 0.6, -0.6
			fw.addFace(p, 1, "auto", axes(int(p), a...))
			fw.addFace(p, 2, "auto", axes(20+int(p), b...))
		}
		g := directRig(t, fw)
		g.r.cfg.DupSim, g.r.cfg.Window = dup, cluster.DefaultWindow
		if err := g.r.similarityPass(context.Background(), "test"); err != nil {
			t.Fatal(err)
		}
		n := len(fw.callsOf("ProposeMerges"))
		if dup > 0 && n != 0 {
			t.Errorf("a merge of two people who share 8 photos was proposed")
		}
		if dup == 0 && n != 1 {
			t.Errorf("without the same-photo rule the pair is proposed as before: %d calls", n)
		}
	}
}
