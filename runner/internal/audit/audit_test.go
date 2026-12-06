package audit

import (
	"bytes"
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/mirror"
)

// vec is a unit vector between axes a and b (all of a when w is 0).
func vec(a, b int, w float64) []float32 {
	v := make([]float32, mirror.Dim)
	v[a] = float32(math.Sqrt(1 - w*w))
	v[b] += float32(w)
	return v
}

func date(s string) time.Time {
	t, err := time.Parse("2006-01-02", s)
	if err != nil {
		panic(err)
	}
	return t
}

func face(id, photo, person int64, by string, v []float32, taken string, source string) mirror.Face {
	f := mirror.Face{ID: id, Photo: photo, Person: person, By: by, Vec: v}
	if taken != "" {
		f.Taken, f.Source = date(taken), source
	}
	return f
}

func TestEmptyLibrary(t *testing.T) {
	r := Run(Input{Model: "m@1"}, Options{})
	var b bytes.Buffer
	r.WriteText(&b)
	js, err := json.Marshal(r)
	if err != nil || r.Totals.Faces != 0 || len(r.Shared) != 0 || len(r.People.Top) != 0 || len(r.Alike.Pairs) != 0 || !strings.Contains(string(js), `"people_who_share_photos":[]`) {
		t.Fatalf("%v %+v\n%s", err, r.Totals, js)
	}
}

func TestTotalsPeopleSharedAndDistributions(t *testing.T) {
	faces := []mirror.Face{
		face(1, 100, 1, "user", vec(0, 2, 0), "2019-01-01", "exif_original"),
		face(2, 100, 2, "user", vec(1, 2, 0), "", ""),
		face(3, 101, 1, "user", vec(0, 2, 0.1), "2019-02-01", "media_info"),
		face(4, 101, 2, "user", vec(1, 2, 0), "2019-02-01", "modified"), // a date nobody can compare
		face(5, 102, 1, "user", vec(0, 2, 0.2), "2025-01-01", "filename"),
		face(6, 102, 2, "user", vec(1, 2, 0), "", ""),
		face(7, 103, 1, "auto", vec(0, 2, 0), "2019-03-01", "gps"),
		face(8, 103, 1, "auto", vec(0, 2, 0), "2019-03-01", "gps"),
		face(9, 104, 0, "", vec(3, 2, 0), "", ""),
		face(10, 105, 0, "user", vec(4, 2, 0), "", ""),
	}
	r := Run(Input{Model: "m@1", Faces: faces, People: map[int64]mirror.PersonInfo{1: {Named: true}}}, Options{Top: 5})
	want := Totals{Faces: 10, ByUser: 6, Auto: 2, Unassigned: 1, Rejected: 1, People: 2, Named: 1, Unnamed: 1, WithDate: 6, WithTrustedDate: 5, Photos: 6, PhotosWithTwo: 4}
	if r.Totals != want {
		t.Fatalf("%+v", r.Totals)
	}
	p := r.People.Top
	if len(p) != 2 || p[0].ID != 1 || p[0].Faces != 5 || p[0].User != 3 || p[0].Auto != 2 || p[0].Twice != 1 || !p[0].Named ||
		p[0].Earliest == nil || !p[0].Earliest.Equal(date("2019-01-01")) || !p[0].Latest.Equal(date("2025-01-01")) ||
		p[1].Earliest != nil || p[1].Twice != 0 || r.People.TwiceAtLeast3 != 0 {
		t.Fatalf("%+v", p)
	}
	if len(r.Shared) != 1 || r.Shared[0] != (SharedRow{1, 2, 3}) {
		t.Fatalf("%+v", r.Shared)
	}
	sp := r.Cosine.SamePhoto
	if sp.Pairs != 4 || sp.All.N != 4 || sp.SamePerson.N != 1 || sp.SamePerson.Mean != 1 || sp.DifferentPeople.N != 3 || sp.SomeUnassigned.N != 0 {
		t.Fatalf("%+v", sp)
	}
	if sp.DifferentPeople.Max > 0.01 || sp.SamePerson.Share[4] != 1 || sp.DifferentPeople.Share[0] != 0 {
		t.Fatalf("%+v", sp)
	}
	// Person 1's user-placed faces 1, 3, 5: 1 and 3 a month apart, the others years apart; person 2's have no trustworthy dates.
	su := r.Cosine.SamePersonUser
	n := map[string]int{}
	for _, b := range su.Buckets {
		n[b.Gap] = b.Dist.N
	}
	if su.Pairs != 6 || su.Sampled != 6 || n["under 3 months"] != 1 || n["over 5 years"] != 2 || n["2-5 years"] != 0 || n["unknown"] != 3 {
		t.Fatalf("%+v %v", su, n)
	}
	if d := r.Cosine.DifferentUser; d.Pairs != 9 || d.Sampled != 9 || d.All.N != 9 {
		t.Fatalf("%+v", d)
	}
	// Every assigned face of person 1 is in: 5 faces, 10 pairs; of person 2, 3 faces, 3 pairs.
	if a := r.Cosine.SamePersonAny; a.Pairs != 13 || a.All.N != 13 {
		t.Fatalf("%+v", a)
	}
	var b bytes.Buffer
	r.WriteText(&b)
	for _, s := range []string{"1. TOTALS", "2. PEOPLE", "3. PEOPLE WHO SHARE", "4d. same person, any assignment", "5. MOST ALIKE", "under 3 months"} {
		if !strings.Contains(b.String(), s) {
			t.Errorf("no %q in\n%s", s, b.String())
		}
	}
}

func TestSamplingIsDeterministicAndStaysInItsClass(t *testing.T) {
	var groups [][]int32
	person := map[int32]int64{}
	next := int32(0)
	for g := 0; g < 50; g++ {
		var members []int32
		for k := 0; k < 3+g%7; k++ {
			members = append(members, next)
			person[next] = int64(g)
			next++
		}
		groups = append(groups, members)
	}
	ps, total := groupPairs(groups, 500, 7)
	again, _ := groupPairs(groups, 500, 7)
	if len(ps) != 500 || total <= 500 {
		t.Fatalf("%d of %d", len(ps), total)
	}
	for k, p := range ps {
		if p != again[k] || p.a == p.b || person[p.a] != person[p.b] {
			t.Fatalf("pair %d: %+v", k, p)
		}
	}
	all := make([]int32, next)
	for i := range all {
		all[i] = int32(i)
	}
	of := func(i int32) int64 { return person[i] }
	cs, ctotal := crossPairs(all, of, 500, 9)
	if len(cs) != 500 || ctotal != choose2(int(next))-total0(groups) {
		t.Fatalf("%d of %d", len(cs), ctotal)
	}
	for _, p := range cs {
		if p.a == p.b || person[p.a] == person[p.b] {
			t.Fatalf("%+v", p)
		}
	}
	// Small enough: every pair, each once.
	if ps, total := groupPairs(groups[:2], 500, 7); int64(len(ps)) != total || total != choose2(3)+choose2(4) {
		t.Fatalf("%d of %d", len(ps), total)
	}
}

func total0(groups [][]int32) int64 {
	var n int64
	for _, g := range groups {
		n += choose2(len(g))
	}
	return n
}

// Two people who look alike (cosine 0.707 between any two of their faces) in the same years, and a third who does
// so in other years.
func TestAlikePeopleAtTheSameTime(t *testing.T) {
	var faces []mirror.Face
	id := int64(0)
	add := func(person int64, v []float32, n int, from string) {
		for i := 0; i < n; i++ {
			id++
			f := face(id, id, person, "auto", v, from, "exif_original")
			f.Taken = f.Taken.AddDate(0, 0, i*3)
			faces = append(faces, f)
		}
	}
	add(1, vec(0, 0, 0), 30, "2019-01-01")
	add(2, vec(0, 1, math.Sqrt(0.5)), 25, "2019-02-01")
	add(3, vec(0, 1, math.Sqrt(0.5)), 22, "2023-01-01")
	// The first photo of persons 1 and 2 also has one of each.
	faces[0].Photo, faces[30].Photo = 9999, 9999
	r := Run(Input{Faces: faces, People: map[int64]mirror.PersonInfo{2: {Named: true}}}, Options{Top: 10})
	rows := map[[2]int64]AlikeRow{}
	for _, a := range r.Alike.Pairs {
		rows[[2]int64{a.A, a.B}] = a
	}
	near, far := rows[[2]int64{1, 2}], rows[[2]int64{1, 3}]
	if near.Smaller != 2 || near.ScoredFaces != 25 || math.Abs(near.All-0.707) > 0.01 || math.Abs(near.Near-0.707) > 0.01 || near.WithCounterparts != 25 || near.SharedPhotos != 1 || !near.BNamed || near.ANamed {
		t.Fatalf("%+v", near)
	}
	if far.Smaller != 3 || math.Abs(far.All-0.707) > 0.01 || far.WithCounterparts != 0 || far.Near != 0 || far.SharedPhotos != 0 {
		t.Fatalf("%+v", far)
	}
	for i := 1; i < len(r.Alike.Pairs); i++ {
		if r.Alike.Pairs[i].All > r.Alike.Pairs[i-1].All {
			t.Fatal("not in order")
		}
	}
}
