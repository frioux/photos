package cluster

import (
	"math/rand"
	"testing"
)

// faceNear is a face of the identity v with some noise: cosine about 0.8 with its siblings.
func faceNear(rng *rand.Rand, v []float32, noise float64) []float32 {
	out := make([]float32, len(v))
	for i := range v {
		out[i] = v[i] + float32(noise*rng.NormFloat64()/22.6)
	}
	return normalize(out)
}

type world struct {
	faces []Assigned
	next  int64
}

func (w *world) add(person int64, anchor bool, vecs ...[]float32) []int64 {
	var ids []int64
	for _, v := range vecs {
		w.next++
		w.faces = append(w.faces, Assigned{ID: w.next, Vec: v, Person: person, Anchor: anchor})
		ids = append(ids, w.next)
	}
	return ids
}

func many(rng *rand.Rand, v []float32, n int, noise float64) [][]float32 {
	var out [][]float32
	for i := 0; i < n; i++ {
		out = append(out, faceNear(rng, v, noise))
	}
	return out
}

// A fragment of a named person's faces, made earlier as a group of its own, is absorbed: its faces would
// find only their group-mates among the nearest neighbours if all groups voted. Two genuinely different
// people are not mixed.
func TestFragmentOfAKnownPersonIsAbsorbedAndStrangersAreNot(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	alice, bob, carol := unitRand(rng), unitRand(rng), unitRand(rng)
	w := &world{}
	w.add(1, true, many(rng, alice, 12, 0.5)...)              // named Alice, faces a user placed
	w.add(2, true, many(rng, bob, 12, 0.5)...)                // named Bob
	fragment := w.add(10, false, many(rng, alice, 8, 0.5)...) // an unnamed group that is Alice
	stranger := w.add(11, false, many(rng, carol, 8, 0.5)...) // an unnamed group that is somebody else
	m := NewMatcher(w.faces)
	byID := map[int64]Assigned{}
	for _, f := range w.faces {
		byID[f.ID] = f
	}
	moved := func(ids []int64) (to map[int64]int) {
		to = map[int64]int{}
		for _, id := range ids {
			f := byID[id]
			if p, _, ok := m.Match(f.Vec, f.Person, AssignOptions{Self: f.ID}); ok && p != f.Person {
				to[p]++
			}
		}
		return
	}
	// The old rule over everything: the fragment's faces are stuck among their group-mates.
	idx := NewIndex(w.faces)
	stuck := 0
	for _, id := range fragment {
		f := byID[id]
		if p, _, ok := idx.Assign(f.Vec, AssignOptions{Self: f.ID}); !ok || p == f.Person {
			stuck++
		}
	}
	if stuck < len(fragment)/2 {
		t.Fatalf("the synthetic fragment is not stuck under the plain rule (%d of %d): the test shows nothing", stuck, len(fragment))
	}
	if got := moved(fragment); got[1] < len(fragment)-1 || got[2] != 0 {
		t.Errorf("the fragment went to %v, want Alice (1)", got)
	}
	if got := moved(stranger); len(got) != 0 {
		t.Errorf("a different person's group moved: %v", got)
	}
	// Faces of Alice's that are auto-placed never leave her for a group nobody has touched.
	w2 := &world{}
	w2.add(1, true, many(rng, alice, 12, 0.5)...)
	autoAlice := w2.add(1, true, many(rng, alice, 3, 0.5)...)
	w2.add(10, false, many(rng, alice, 10, 0.3)...) // a tight unnamed group near Alice
	m2 := NewMatcher(w2.faces)
	for _, id := range autoAlice {
		for _, f := range w2.faces {
			if f.ID == id {
				if p, _, ok := m2.Match(f.Vec, 1, AssignOptions{Self: f.ID}); ok && p != 1 {
					t.Errorf("an anchored person's face went to %d", p)
				}
			}
		}
	}
}

func TestUnplacedGroupsStillGainFacesByTheirOwnRule(t *testing.T) {
	rng := rand.New(rand.NewSource(8))
	dana := unitRand(rng)
	w := &world{}
	w.add(20, false, many(rng, dana, 8, 0.5)...) // an unnamed group, no anchors anywhere
	m := NewMatcher(w.faces)
	p, _, ok := m.Match(faceNear(rng, dana, 0.5), 0, AssignOptions{})
	if !ok || p != 20 {
		t.Fatalf("a new face of an unnamed group's person: %d %v", p, ok)
	}
	// A face rejected from that group is not offered it.
	if _, _, ok := m.Match(faceNear(rng, dana, 0.5), 0, AssignOptions{Rejected: map[int64]bool{20: true}}); ok {
		t.Fatal("proposed a rejected person")
	}
}
