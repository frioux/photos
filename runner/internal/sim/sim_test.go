package sim

import (
	"math"
	"math/rand"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

func unit(rng *rand.Rand) []float32 {
	v := make([]float32, 512)
	for i := range v {
		v[i] = float32(rng.NormFloat64())
	}
	return norm(v)
}

func norm(v []float32) []float32 {
	var s float64
	for _, x := range v {
		s += float64(x * x)
	}
	for i := range v {
		v[i] /= float32(math.Sqrt(s))
	}
	return v
}

func near(rng *rand.Rand, v []float32, noise float64) []float32 {
	out := make([]float32, len(v))
	for i := range v {
		out[i] = v[i] + float32(noise*rng.NormFloat64()/22.6)
	}
	return norm(out)
}

// siblingsInOneBlob: two siblings whose faces are alike (cosine about 0.45 across, 0.8 within) and who share every
// photo, all of them in person 1; and a stranger, person 2, who is not.
func siblingsInOneBlob(n int) Input {
	rng := rand.New(rand.NewSource(1))
	c, a, b := unit(rng), unit(rng), unit(rng)
	mix := func(x []float32) []float32 {
		out := make([]float32, len(c))
		for i := range out {
			out[i] = c[i] + 0.9*x[i]
		}
		return norm(out)
	}
	ia, ib, stranger := mix(a), mix(b), unit(rng)
	var in Input
	var id int64
	add := func(photo, person int64, v []float32) {
		id++
		in.Faces = append(in.Faces, mirror.Face{ID: id, Photo: photo, Model: "m", Person: person, By: "auto", Vec: v,
			Taken: time.Date(2015, 1, 1, 0, 0, 0, 0, time.UTC), Source: "exif_original"})
	}
	for p := 1; p <= n; p++ {
		add(int64(p), 1, near(rng, ia, 0.5))
		add(int64(p), 1, near(rng, ib, 0.5))
	}
	for p := 1; p <= 12; p++ {
		add(int64(1000+p), 2, near(rng, stranger, 0.5))
	}
	return in
}

func bigGroups(r Result) int {
	n := 0
	for _, o := range r.Outcomes {
		for _, d := range o.Destinations {
			if d.Faces >= 20 {
				n++
			}
		}
	}
	return n
}

func TestSiblingsDissolvedFromOneBlobComeBackAsTwoGroupsUnderTheRulesAndOneWithout(t *testing.T) {
	w, err := NewWorld(siblingsInOneBlob(60), "all", 0.5)
	if err != nil {
		t.Fatal(err)
	}
	if w.DissolvedFaces != 132 || w.HeldOutPhotos < 15 {
		t.Fatalf("dissolved %d, held out %d", w.DissolvedFaces, w.HeldOutPhotos)
	}
	base, twice := w.Baseline(0.6)
	if base.Violating != base.Pairs || base.Pairs == 0 || twice != 60 {
		t.Fatalf("the blob is all violations: %+v twice %d", base, twice)
	}
	common := Params{MinSim: 0.4, K: 40, Merge: 0.4, MaxShared: 2, MaxSharedFrac: cluster.NoLimit, MinFaces: 5, Rounds: 3}
	rules := common
	rules.SamePhoto = true
	got := w.Run(rules, &Cache{}, nil)
	if got.Groups.NewGroups < 2 || bigGroups(got) < 2 {
		t.Fatalf("with the rules: want two groups, got %+v", got.Groups)
	}
	if got.Violations.Violating != 0 || got.TwicePhotos != 0 {
		t.Fatalf("with the rules: violations %+v twice %d", got.Violations, got.TwicePhotos)
	}
	if got.MergeCount != 0 {
		t.Fatalf("siblings who share photos were merged: %+v", got.Merges)
	}
	got = w.Run(common, nil, nil)
	if got.Groups.GroupSizes.Max != 120 || got.Violations.Violating == 0 {
		t.Fatalf("without the rules: want one blob with violations, got %+v %+v", got.Groups, got.Violations)
	}
}

// With no dates at all the rules still work, and a window with no dates changes nothing.
func TestNoDatesIsThePlainRulePlusTheSamePhotoRule(t *testing.T) {
	in := siblingsInOneBlob(40)
	for i := range in.Faces {
		in.Faces[i].Taken, in.Faces[i].Source = time.Time{}, ""
	}
	w, err := NewWorld(in, "1", 0.5)
	if err != nil {
		t.Fatal(err)
	}
	p := Params{SamePhoto: true, MinSim: 0.4, K: 40, Rounds: 2}
	a := w.Run(p, nil, nil)
	p.Window = 365 * 24 * time.Hour
	b := w.Run(p, nil, nil)
	if a.Groups.NewGroups != b.Groups.NewGroups || a.Violations != b.Violations {
		t.Fatalf("a window without dates changed the result: %+v vs %+v", a.Groups, b.Groups)
	}
	if a.Groups.NewGroups < 2 || a.Violations.Violating != 0 {
		t.Fatalf("%+v %+v", a.Groups, a.Violations)
	}
}

func TestDissolveSpecs(t *testing.T) {
	in := siblingsInOneBlob(10) // person 1 has 10 photos with two faces; person 2 has none
	for _, c := range []struct {
		spec string
		want int
	}{{"twice>=3", 20}, {"twice>=11", 0}, {"2", 12}, {"1,2", 32}, {"none", 0}, {"all", 32}} {
		w, err := NewWorld(in, c.spec, 0.5)
		if err != nil || w.DissolvedFaces != c.want {
			t.Fatalf("%q: %d faces dissolved, err %v, want %d", c.spec, w.DissolvedFaces, err, c.want)
		}
	}
	for _, bad := range []string{"twice>=x", "a,b"} {
		if _, err := NewWorld(in, bad, 0.5); err == nil {
			t.Fatalf("%q should be an error", bad)
		}
	}
	// A face a user placed is never dissolved.
	in.Faces[0].By = "user"
	if w, _ := NewWorld(in, "all", 0.5); w.DissolvedFaces != 31 {
		t.Fatalf("dissolved %d", w.DissolvedFaces)
	}
}

// The same case as cluster's TestFragmentOfAKnownPersonIsAbsorbedAndStrangersAreNot, through the simulation's own
// assignment: a provisional group that is a named person's face moves to her without -seeds, as it does in run's
// reassign, and an unrelated group stays where it is.
func TestAssignMovesAProvisionalGroupIntoTheNamedPerson(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	alice, carol := unit(rng), unit(rng)
	var in Input
	in.People = map[int64]mirror.PersonInfo{1: {Named: true}}
	var id int64
	add := func(person int64, by string, v []float32, n int) {
		for i := 0; i < n; i++ {
			id++
			in.Faces = append(in.Faces, mirror.Face{ID: id, Model: "m", Person: person, By: by, Vec: near(rng, v, 0.5)})
		}
	}
	add(1, "user", alice, 12) // named Alice, faces a user placed
	add(2, "auto", alice, 8)  // an unnamed group that is Alice
	add(3, "auto", carol, 8)  // an unnamed group that is somebody else
	w, err := NewWorld(in, "none", 0)
	if err != nil {
		t.Fatal(err)
	}
	p := Params{}
	p.defaults()
	st := &runState{w: w, p: p, meta: make([]cluster.Meta, len(w.faces)), cur: append([]int64(nil), w.start...),
		anchored: map[int64]bool{1: true}}
	if !st.assign() {
		t.Fatal("nothing was assigned")
	}
	to := map[int64]int{}
	for i, f := range w.faces {
		if f.Person != 1 {
			to[st.cur[i]]++
		}
	}
	if to[1] != 8 || to[3] != 8 || to[2] != 0 {
		t.Errorf("faces of groups 2 and 3 ended in %v, want the 8 of group 2 in person 1 and the 8 of group 3 in person 3", to)
	}
}
