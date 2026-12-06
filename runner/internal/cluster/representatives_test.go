package cluster

import (
	"math/rand"
	"testing"
	"time"
)

// blob makes n faces around centre (cosine to each other about 0.7), ids from first, photos from first, all
// of one date unless t is zero.
func blob(rng *rand.Rand, centre []float32, n int, first int64, t time.Time) DatedPerson {
	var p DatedPerson
	for i := 0; i < n; i++ {
		v := unitRand(rng)
		for k := range v {
			v[k] = centre[k] + 0.7*v[k]
		}
		p.IDs = append(p.IDs, first+int64(i))
		p.Vecs = append(p.Vecs, normalize(v))
		p.Meta = append(p.Meta, Meta{Photo: first + int64(i), Taken: t})
	}
	return p
}

func join(a, b DatedPerson) DatedPerson {
	a.IDs = append(a.IDs, b.IDs...)
	a.Vecs = append(a.Vecs, b.Vecs...)
	a.Meta = append(a.Meta, b.Meta...)
	return a
}

func TestTypicalSuggestsFacesOfEveryAge(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	var p DatedPerson
	for y := 0; y < 6; y++ {
		p = join(p, blob(rng, unitRand(rng), 10, int64(100*(y+1)), time.Date(2015+y, 6, 1, 0, 0, 0, 0, time.UTC)))
	}
	faces, _ := Typical(p, nil)
	if len(faces) != 12 {
		t.Fatalf("%d faces", len(faces))
	}
	years := map[int64]int{}
	for _, id := range faces {
		years[id/100]++
	}
	if len(years) != 6 {
		t.Errorf("faces of %d ages: %v", len(years), years)
	}
	for y, n := range years {
		if n > 2 {
			t.Errorf("%d faces of age %d", n, y)
		}
	}
}

func TestTypicalFillsUpWhenThereIsOneYear(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	p := blob(rng, unitRand(rng), 30, 1, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	faces, _ := Typical(p, nil)
	if len(faces) != 12 {
		t.Errorf("%d faces from one year, want 12", len(faces))
	}
}

func TestTypicalOfAMixIsTheLargerIndividual(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	big := blob(rng, unitRand(rng), 70, 1, time.Time{})
	small := blob(rng, unitRand(rng), 30, 1001, time.Time{})
	faces, core := Typical(join(big, small), nil)
	if len(core) != repCore {
		t.Fatalf("core of %d: %v", len(core), core)
	}
	for _, id := range core {
		if id > 1000 {
			t.Errorf("core has face %d of the smaller individual: %v", id, core)
		}
	}
	for _, id := range faces[:6] {
		if id > 1000 {
			t.Errorf("a suggestion of the smaller individual among the best: %v", faces)
		}
	}
}

func TestTypicalCoreStartsFromAFaceAUserPlaced(t *testing.T) {
	rng := rand.New(rand.NewSource(4))
	big := blob(rng, unitRand(rng), 70, 1, time.Time{})
	small := blob(rng, unitRand(rng), 30, 1001, time.Time{})
	p := join(big, small)
	placed := make([]bool, len(p.IDs))
	placed[75] = true // a face of the smaller one
	_, core := Typical(p, placed)
	if core[0] != p.IDs[75] {
		t.Fatalf("core %v does not start with the placed face %d", core, p.IDs[75])
	}
	for _, id := range core {
		if id < 1001 {
			t.Errorf("face %d of the other individual in the core %v", id, core)
		}
	}
}

func TestTypicalNeverTakesTwoFacesOfOnePhoto(t *testing.T) {
	rng := rand.New(rand.NewSource(5))
	p := blob(rng, unitRand(rng), 60, 1, time.Time{})
	for i := range p.Meta {
		p.Meta[i].Photo = int64(i/3 + 1) // three faces a photo
	}
	faces, core := Typical(p, nil)
	for _, list := range [][]int64{faces, core} {
		seen := map[int64]bool{}
		for _, id := range list {
			ph := p.Meta[id-1].Photo
			if seen[ph] {
				t.Errorf("photo %d twice in %v", ph, list)
			}
			seen[ph] = true
		}
	}
}

func TestTypicalCoreSkipsNearDuplicates(t *testing.T) {
	rng := rand.New(rand.NewSource(6))
	p := blob(rng, unitRand(rng), 20, 1, time.Time{})
	// Face 21 to 40 are almost the same as face 1 (a burst).
	for i := 0; i < 20; i++ {
		v := append([]float32(nil), p.Vecs[0]...)
		w := unitRand(rng)
		for k := range v {
			v[k] += 0.02 * w[k]
		}
		p.IDs = append(p.IDs, int64(21+i))
		p.Vecs = append(p.Vecs, normalize(v))
		p.Meta = append(p.Meta, Meta{Photo: int64(21 + i)})
	}
	_, core := Typical(p, []bool{true})
	for i, a := range core {
		for _, b := range core[:i] {
			if d := dot(p.Vecs[a-1], p.Vecs[b-1]); d >= repDupSim {
				t.Errorf("faces %d and %d of the core are %.2f alike", a, b, d)
			}
		}
	}
}

func TestTypicalOfFewFacesIsThemAsTheyAre(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	p := blob(rng, unitRand(rng), 2, 5, time.Time{})
	faces, core := Typical(p, nil)
	if len(faces) != 2 || len(core) != 2 || faces[0] != 5 || faces[1] != 6 {
		t.Errorf("faces %v core %v", faces, core)
	}
	if f, c := Typical(DatedPerson{}, nil); f != nil || c != nil {
		t.Errorf("an empty person has %v %v", f, c)
	}
}
