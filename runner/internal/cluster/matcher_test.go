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

// addConfirmed is add for faces a user placed.
func (w *world) addConfirmed(person int64, vecs ...[]float32) []int64 {
	ids := w.add(person, true, vecs...)
	for i := range w.faces {
		for _, id := range ids {
			if w.faces[i].ID == id {
				w.faces[i].Confirmed = true
			}
		}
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
			if p, _, ok := m.match(f.Vec, f.Person, AssignOptions{Self: f.ID}, nil); ok && p != f.Person {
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
		if p, _, ok := idx.assign(f.Vec, AssignOptions{Self: f.ID}, nil); !ok || p == f.Person {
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
				if p, _, ok := m2.match(f.Vec, 1, AssignOptions{Self: f.ID}, nil); ok && p != 1 {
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
	p, _, ok := m.match(faceNear(rng, dana, 0.5), 0, AssignOptions{}, nil)
	if !ok || p != 20 {
		t.Fatalf("a new face of an unnamed group's person: %d %v", p, ok)
	}
	// A face rejected from that group is not offered it.
	if _, _, ok := m.match(faceNear(rng, dana, 0.5), 0, AssignOptions{Rejected: map[int64]bool{20: true}}, nil); ok {
		t.Fatal("proposed a rejected person")
	}
}

// Two siblings whose faces are mingled in person 1 (every one an anchor, so they vouch for each other under
// the anchor vote) are told apart by the faces users placed, and only by those.
func TestConfirmedFacesDecideBetweenLookAlikes(t *testing.T) {
	rng := rand.New(rand.NewSource(11))
	alice := unitRand(rng)
	bobRaw := unitRand(rng)
	bob := make([]float32, len(alice))
	for i := range bob {
		bob[i] = 0.6*alice[i] + 0.8*bobRaw[i]
	}
	normalize(bob)
	// Orthogonalising bobRaw is not needed: its dot with alice is about 0.04, so the siblings are near 0.6.
	build := func(confirmedAlice, confirmedBob2 int) (w *world, aliceIn1, bobIn1, bobIn2 []int64) {
		w = &world{}
		if confirmedAlice > 0 {
			w.addConfirmed(1, many(rng, alice, confirmedAlice, 0.5)...)
		}
		aliceIn1 = w.add(1, true, many(rng, alice, 20, 0.5)...)
		bobIn1 = w.add(1, true, many(rng, bob, 15, 0.5)...)
		if confirmedBob2 > 0 {
			w.addConfirmed(2, many(rng, bob, confirmedBob2, 0.5)...)
		}
		bobIn2 = w.add(2, true, many(rng, bob, 5, 0.5)...)
		return
	}
	// proposals are the people each face is sent to by the Matcher (0 for staying).
	proposals := func(w *world, ids []int64, o func(id int64) AssignOptions) (to map[int64]int) {
		m := NewMatcher(w.faces)
		to = map[int64]int{}
		for _, id := range ids {
			for _, f := range w.faces {
				if f.ID != id {
					continue
				}
				opt := AssignOptions{Self: f.ID}
				if o != nil {
					opt = o(id)
					opt.Self = f.ID
				}
				if p, _, ok := m.match(f.Vec, f.Person, opt, nil); ok && p != f.Person {
					to[p]++
				}
			}
		}
		return
	}
	same, cross := Dot(faceNear(rng, alice, 0.5), faceNear(rng, alice, 0.5)), Dot(faceNear(rng, alice, 0.5), faceNear(rng, bob, 0.5))
	t.Logf("same person %.2f, cross siblings %.2f", same, cross)
	if same < 0.7 || cross < 0.35 || cross > 0.55 {
		t.Fatalf("the synthetic siblings are not alike enough to show anything: same %.2f cross %.2f", same, cross)
	}

	// No confirmed face anywhere: the sibling's faces vouch for each other and stay (the old behaviour).
	w, _, bobIn1, _ := build(0, 0)
	if got := proposals(w, bobIn1, nil); got[2] > len(bobIn1)/3 {
		t.Fatalf("precondition: %d of %d sibling faces already move without confirmed faces", got[2], len(bobIn1))
	}

	// A few faces confirmed on each side.
	w, aliceIn1, bobIn1, bobIn2 := build(4, 4)
	if got := proposals(w, bobIn1, nil); got[2] < len(bobIn1)-1 {
		t.Errorf("sibling faces in person 1 moved to %v, want nearly all to 2", got)
	}
	if got := proposals(w, aliceIn1, nil); len(got) != 0 {
		t.Errorf("faces of person 1's own moved: %v", got)
	}
	if got := proposals(w, bobIn2, nil); len(got) != 0 {
		t.Errorf("faces already in person 2 moved: %v", got)
	}

	// Confirmed only in person 2: person 1 has nothing a user said, so the tier does not apply.
	w, _, bobIn1, _ = build(0, 4)
	if got := proposals(w, bobIn1, nil); got[2] > len(bobIn1)/3 {
		t.Errorf("without a confirmed face in person 1, %d of %d moved", got[2], len(bobIn1))
	}

	// A person the face was rejected from is not proposed.
	w, _, bobIn1, _ = build(4, 4)
	rejected := func(int64) AssignOptions { return AssignOptions{Rejected: map[int64]bool{2: true}} }
	if got := proposals(w, bobIn1, rejected); got[2] != 0 {
		t.Errorf("proposed a rejected person for %d faces", got[2])
	}
}
