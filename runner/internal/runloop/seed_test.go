package runloop

import (
	"context"
	"testing"
)

// seedRig is a runner that has the mirror of the Worker's library and nothing else to do.
func seedRig(t *testing.T, fw *fakeWorker) *rig {
	fw.mutate(func() { fw.hasPeople = true })
	g := directRig(t, fw)
	g.r.cfg = rules(g.r.cfg)
	return g
}

func clusterOnce(t *testing.T, g *rig) {
	t.Helper()
	ctx := context.Background()
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatal(err)
	}
	if err := g.r.clusterUnassigned(ctx); err != nil {
		t.Fatal(err)
	}
}

// faceCount is how many faces the person holds.
func faceCount(fw *fakeWorker, person int64) int {
	n := 0
	for _, f := range fw.liveFaces() {
		if f.person == person {
			n++
		}
	}
	return n
}

// A named person left with one face gets the faces of her that are still unassigned, and they do not become a group.
func TestASeedPersonGetsTheUnassignedFacesOfItsCluster(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addFace(1, 1, "auto", vec(0, 0))
	for i := 0; i < 30; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 1+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if n := faceCount(fw, 1); n != 31 {
		t.Errorf("person 1 holds %d faces, want 31", n)
	}
	if n := len(fw.callsOf("Clusters")); n != 0 {
		t.Errorf("%d Clusters calls: a new group was made", n)
	}
}

// Seed faces of two people in one cluster: the runner does not guess.
func TestDisagreeingSeedsMakeAnUnnamedGroup(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addNamed(2)
	fw.addFace(1, 1, "auto", vec(0, 0))
	fw.addFace(2, 2, "auto", vec(0, 1))
	for i := 0; i < 25; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 2+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if n := faceCount(fw, 1) + faceCount(fw, 2); n != 2 {
		t.Errorf("the seed people hold %d faces, want their 2", n)
	}
	calls := fw.callsOf("Clusters")
	if len(calls) != 1 || len(calls[0].args["groups"].([]any)) != 1 {
		t.Fatalf("Clusters calls: %v", calls)
	}
	if n := len(calls[0].args["groups"].([]any)[0].([]any)); n != 25 {
		t.Errorf("the group has %d faces, want the 25 unassigned", n)
	}
	if len(fw.callsOf("Assign")) != 0 {
		t.Error("faces were assigned to a seed person")
	}
}

// A small group nobody named or touched is not a seed: it keeps its faces and the cluster around it is a new group.
func TestAnUnnamedUntouchedSmallGroupIsNotASeed(t *testing.T) {
	fw := newFake(t)
	fw.addPerson(1)
	for i := 0; i < 3; i++ {
		fw.addFace(1+int64(i), 1, "auto", vec(0, i))
	}
	for i := 0; i < 30; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 5+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if n := faceCount(fw, 1); n != 3 {
		t.Errorf("person 1 holds %d faces, want 3", n)
	}
	if len(fw.callsOf("Clusters")) != 1 {
		t.Error("no new group was made")
	}
}

// A person with a face a user placed is a seed although she has no name.
func TestAPersonWithAUserPlacedFaceIsASeed(t *testing.T) {
	fw := newFake(t)
	fw.addPerson(1)
	fw.addFace(1, 1, "user", vec(0, 0))
	for i := 0; i < 10; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 1+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if n := faceCount(fw, 1); n != 11 {
		t.Errorf("person 1 holds %d faces, want 11", n)
	}
}

// A face a user rejected from the person is not proposed to her, though the rest of its cluster is.
func TestARejectedFaceIsNotProposedToTheSeedPerson(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addFace(1, 1, "auto", vec(0, 0))
	var rejected *fFace
	for i := 0; i < 30; i++ {
		fc := fw.addFace(10+int64(i), 0, "", vec(0, 1+i))
		if i == 0 {
			rejected = fc
		}
	}
	fw.mutate(func() { rejected.rejected[1] = true })
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if rejected.person != 0 {
		t.Errorf("the rejected face went to person %d", rejected.person)
	}
	if n := faceCount(fw, 1); n != 30 {
		t.Errorf("person 1 holds %d faces, want 30", n)
	}
}

// Two faces of one photo that look unlike each other do not both go to the person, nor one that clashes with her
// own face of the photo.
func TestASeedClusterKeepsFacesOfOnePhotoApart(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addFace(1, 1, "auto", vec(0, 0))
	for i := 0; i < 20; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 1+i))
	}
	clash := fw.addFace(1, 0, "", axes(1, 0.55, 0.835)) // the seed's photo, a different face
	a := fw.addFace(40, 0, "", axes(2, 0.8, 0.6))
	b := fw.addFace(40, 0, "", axes(3, 0.8, -0.6))
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if clash.person == 1 {
		t.Error("a second face of the seed's photo was given to her")
	}
	if a.person == 1 && b.person == 1 {
		t.Error("two different faces of one photo were given to one person")
	}
	if n := faceCount(fw, 1); n < 20 {
		t.Errorf("person 1 holds %d faces: the rest should have come", n)
	}
}

// addBig adds a person of n automatic faces around axis dir, one of them placed by a user, starting at photo first.
func addBig(fw *fakeWorker, person int64, dir, n int, first int64) {
	fw.addNamed(person)
	for i := 0; i < n; i++ {
		by := "auto"
		if i == 0 {
			by = "user"
		}
		fw.addFace(first+int64(i), person, by, vec(dir, i))
	}
}

// A face a user placed is a seed whatever the size of its person: a big person gets the unassigned faces of its cluster.
func TestAUserPlacedFaceOfABigPersonIsASeed(t *testing.T) {
	fw := newFake(t)
	addBig(fw, 1, 0, 100, 1000)
	for i := 0; i < 20; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 200+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if n := faceCount(fw, 1); n != 120 {
		t.Errorf("person 1 holds %d faces, want 120", n)
	}
	if n := len(fw.callsOf("Clusters")); n != 0 {
		t.Errorf("%d Clusters calls: a new group was made", n)
	}
}

// The case of a mixed person rebuilt: two identities are unassigned, a user placed one face of each, of a small
// person and of a big one. Each cluster goes to its own person.
func TestEachClusterGoesToThePersonWhoseUserPlacedFaceItHolds(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addFace(1, 1, "user", vec(0, 0))
	addBig(fw, 2, 5, 100, 1000)
	var a, b []*fFace
	for i := 0; i < 20; i++ {
		a = append(a, fw.addFace(10+int64(i), 0, "", vec(0, 1+i)))
		b = append(b, fw.addFace(40+int64(i), 0, "", vec(5, 300+i)))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	for i := range a {
		if a[i].person != 1 || b[i].person != 2 {
			t.Fatalf("face %d went to %d and %d, want 1 and 2", i, a[i].person, b[i].person)
		}
	}
	if len(fw.callsOf("Clusters")) != 0 {
		t.Error("a new group was made")
	}
}

// User-placed faces of two people in one cluster: nobody is guessed, the unassigned faces make a new group.
func TestUserPlacedFacesOfTwoPeopleMakeAnUnnamedGroup(t *testing.T) {
	fw := newFake(t)
	addBig(fw, 1, 0, 30, 1000)
	addBig(fw, 2, 0, 30, 2000)
	for i := 0; i < 25; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 100+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if len(fw.callsOf("Assign")) != 0 {
		t.Error("faces were assigned")
	}
	calls := fw.callsOf("Clusters")
	if len(calls) != 1 || len(calls[0].args["groups"].([]any)) != 1 {
		t.Fatalf("Clusters calls: %v", calls)
	}
}

// A user-placed face of one person beats guessed seed faces of a small named person in the same cluster.
func TestAUserPlacedSeedBeatsGuessedSeeds(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addNamed(2)
	fw.addFace(1, 1, "user", vec(0, 0))
	fw.addFace(2, 2, "auto", vec(0, 1))
	for i := 0; i < 25; i++ {
		fw.addFace(10+int64(i), 0, "", vec(0, 2+i))
	}
	g := seedRig(t, fw)
	clusterOnce(t, g)
	if n := faceCount(fw, 1); n != 26 {
		t.Errorf("person 1 holds %d faces, want 26", n)
	}
	if n := faceCount(fw, 2); n != 1 {
		t.Errorf("person 2 holds %d faces, want its 1", n)
	}
	if len(fw.callsOf("Clusters")) != 0 {
		t.Error("a new group was made")
	}
}
