package runloop

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/mirror"
)

func claimKinds(fw *fakeWorker) [][]any {
	var out [][]any
	for _, c := range fw.callsOf("Claim") {
		out = append(out, c.args["kinds"].([]any))
	}
	return out
}

func TestExtendKeepsTheLeasesOfItemsStillWaiting(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 3; id++ {
		fw.addFacesPhoto(id)
	}
	// One worker, 700 ms an item, a 1 s lease: the third item would be waiting 1.4 s without Extend.
	det := &fakeDet{per: 1, delay: 700 * time.Millisecond}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, StopAfter: 3, Batch: 3, Workers: 1, LeaseSeconds: 1, LeaseMargin: 50 * time.Millisecond})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	for id := int64(1); id <= 3; id++ {
		if fw.photo(id).state["faces"] != "done" || fw.photo(id).tries["faces"] != 1 {
			t.Errorf("photo %d: %v tries %d", id, fw.photo(id).state, fw.photo(id).tries["faces"])
		}
	}
	if len(fw.callsOf("Extend")) == 0 || g.r.leasesExtended.Load() == 0 {
		t.Fatal("no lease was extended")
	}
	if len(fw.callsOf("Release")) != 0 || len(fw.callsOf("Fail")) != 0 {
		t.Error("something was released or failed")
	}
	ext := fw.callsOf("Extend")[0].args
	if ext["lease_s"] != 1.0 || len(ext["items"].([]any)) == 0 {
		t.Errorf("%v", ext)
	}
}

func TestAStaleAnswerToExtendStopsTheItemAndReleasesNothing(t *testing.T) {
	fw := newFake(t)
	p := fw.addFacesPhoto(1)
	det := &fakeDet{per: 1, gate: make(chan struct{}), entered: make(chan struct{}, 4)}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, LeaseSeconds: 1, LeaseMargin: 50 * time.Millisecond})
	g.start()
	<-det.entered
	fw.mutate(func() { p.version = "v1-changed" }) // the file changed: the claim is not the current one
	eventually(t, "an Extend that says stale", func() bool { return len(fw.callsOf("Extend")) > 0 })
	time.Sleep(100 * time.Millisecond)
	close(det.gate)
	// The photo is claimed again with its new content and done.
	eventually(t, "the photo done with its new version", func() bool { return fw.photo(1).state["faces"] == "done" })
	if n := len(fw.callsOf("Fail")); n != 0 {
		t.Errorf("%d Fail calls for a stale claim", n)
	}
	for _, c := range fw.callsOf("Release") {
		t.Errorf("a stale claim was released: %v", c.args)
	}
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}

func TestReassignIsClaimedWithTheOtherKindsAndNeverProbed(t *testing.T) {
	fw := newFake(t)
	fw.addPerson(1)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", vec(0, i))
	}
	fw.addFacesPhoto(1)
	fw.mutate(func() { fw.reassignSeq = 1 })
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces", "reassign"}, StopAfter: 2, ClusterAfter: 1000})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if fw.reassignDone != 1 || fw.photo(1).state["faces"] != "done" {
		t.Fatalf("reassign done %d, faces %v", fw.reassignDone, fw.photo(1).state)
	}
	for _, k := range claimKinds(fw) {
		if !reflect.DeepEqual(k, []any{"reassign", "faces"}) {
			t.Errorf("a Claim of %v: reassign is asked for with the other kinds, never by itself", k)
		}
	}
	// The Worker's hints of a Report are used: a Report that says a pass is ready is acted on.
	g.r.setHints(true, true)
	if !g.r.reassignReady() || !g.r.reassignReady() || g.r.reassignReady() {
		t.Error("a ready hint is followed twice and then left to the Worker's wake")
	}
	g.r.setHints(false, true)
	if g.r.reassignReady() {
		t.Error("followed a hint that was not there")
	}
}

func TestAFragmentOfANamedPersonMovesToThemAtAReassignPass(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addPerson(10)
	fw.addPerson(11)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", vec(0, i)) // the named person
	}
	var fragment []*fFace
	for i := 0; i < 6; i++ {
		fragment = append(fragment, fw.addFace(200, 10, "auto", vec(0, 20+i))) // an unnamed group that is the same person
	}
	var strangers []*fFace
	for i := 0; i < 6; i++ {
		strangers = append(strangers, fw.addFace(300, 11, "auto", vec(9, 40+i))) // a different person's group
	}
	fw.mutate(func() { fw.reassignSeq = 1 })
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1, MergeThreshold: 2})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	for _, f := range fragment {
		if got := fw.face(f.id); got.person != 1 || got.by != "auto" {
			t.Errorf("a fragment face stayed: %+v", got)
		}
	}
	for _, f := range strangers {
		if got := fw.face(f.id); got.person != 11 {
			t.Errorf("a stranger's face moved: %+v", got)
		}
	}
}

// similarityWorld seeds n people of 4 faces each, all alike, so that every pair is a candidate.
func similarityWorld(fw *fakeWorker, n int) {
	for p := int64(1); p <= int64(n); p++ {
		for i := 0; i < 4; i++ {
			fw.addFace(p*10+int64(i), p, "auto", vec(0, int(p)*7+i))
		}
	}
}

func TestSimilarityIsReplacedInGenerationsOfAtMost500PairsAndSkipsDifferentPeople(t *testing.T) {
	fw := newFake(t)
	similarityWorld(fw, 60)
	fw.mutate(func() {
		fw.different = append(fw.different, [2]int64{1, 2}, [2]int64{3, 4})
		fw.reassignSeq = 1
	})
	cfg := Config{Kinds: []string{"reassign"}, StopAfter: 1, MergeThreshold: 2}
	g := newRig(t, fw, &fakeDet{}, cfg)
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	calls := fw.callsOf("SimilarityReplace")
	if len(calls) < 2 {
		t.Fatalf("%d SimilarityReplace calls: the pairs fit in one", len(calls))
	}
	gen := calls[0].args["generation"]
	total := 0
	for i, c := range calls {
		pairs := c.args["pairs"].([]any)
		if len(pairs) > 500 || c.args["generation"] != gen || (c.args["final"] == true) != (i == len(calls)-1) {
			t.Errorf("call %d: %d pairs, generation %v, final %v", i, len(pairs), c.args["generation"], c.args["final"])
		}
		total += len(pairs)
		for _, raw := range pairs {
			p := raw.(map[string]any)
			a, b := int64(p["person_a"].(float64)), int64(p["person_b"].(float64))
			if a >= b || (a == 1 && b == 2) || (a == 3 && b == 4) {
				t.Fatalf("pair %v: a decided-different pair, or out of order", p)
			}
			sc := p["score"].(float64)
			fa, fb := p["faces_a"].([]any), p["faces_b"].([]any)
			if sc < 0.3 || sc > 1 || len(fa) == 0 || len(fa) > 8 || len(fb) == 0 || len(fb) > 8 {
				t.Fatalf("pair %v", p)
			}
			for _, id := range fa {
				if fw.face(int64(id.(float64))).person != a {
					t.Fatalf("face %v is not person %d's", id, a)
				}
			}
		}
	}
	fw.mu.Lock()
	live, liveGen := len(fw.simLive), fw.simGen
	fw.mu.Unlock()
	if live != total || float64(liveGen) != gen {
		t.Errorf("the live list has %d pairs of generation %d, sent %d of %v", live, liveGen, total, gen)
	}
	pulls := fw.callsOf("PullDifferent")
	if len(pulls) == 0 || pulls[0].args["since"] != "" {
		t.Fatalf("PullDifferent %v", pulls)
	}
	// A second pass, after a restart: a new generation, and only what is new is pulled.
	fw.mutate(func() { fw.reassignSeq = 2; fw.different = append(fw.different, [2]int64{5, 6}) })
	g2 := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1, MergeThreshold: 2, DataDir: g.r.cfg.DataDir})
	if err := g2.run(); err != nil {
		t.Fatal(err)
	}
	pulls = fw.callsOf("PullDifferent")
	if first := pulls[len(calls)*0+1]; first.args["since"] != "2" {
		t.Errorf("the watermark of the decisions was not cached with the mirror: %v", first.args)
	}
	all := fw.callsOf("SimilarityReplace")
	newGen := all[len(all)-1].args["generation"].(float64)
	if newGen <= gen.(float64) {
		t.Errorf("generation %v does not grow past %v", newGen, gen)
	}
	for _, c := range all[len(calls):] {
		for _, raw := range c.args["pairs"].([]any) {
			p := raw.(map[string]any)
			if a, b := p["person_a"].(float64), p["person_b"].(float64); a == 5 && b == 6 {
				t.Fatal("a pair decided different since the first pass was sent")
			}
		}
	}
}

// directRig is a runner whose people can be compared without a reassign pass (which would first move the
// faces of a fragment to the person it belongs to, leaving nothing to merge).
func directRig(t *testing.T, fw *fakeWorker) *rig {
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), g.r.det.Model())
	g.r.setHints(false, true)
	return g
}

func TestMergesAreProposedOnlyWhereTheRulesLikelyAllowAndRefusalsAreCounted(t *testing.T) {
	fw := newFake(t)
	group := func(person int64, by string, dir int, first int) {
		fw.addPerson(person)
		for i := 0; i < 6; i++ {
			fw.addFace(person*10+int64(i), person, by, vec(dir, first+i))
		}
	}
	group(1, "user", 0, 0) // named Alice, placed by a user
	fw.addNamed(1)
	group(2, "auto", 0, 10) // an unnamed group of Alice: merges into her
	group(3, "auto", 5, 0)  // somebody else
	group(4, "user", 10, 0) // two named people who look alike: never proposed
	fw.addNamed(4)
	group(5, "user", 10, 10)
	fw.addNamed(5)
	group(6, "auto", 20, 0) // a hidden group and another that is like it: proposed, and refused
	group(7, "auto", 20, 10)
	fw.mutate(func() { fw.hidden[6] = true })
	group(8, "auto", 30, 0) // three unnamed groups of one person: which merges into which is a coin toss
	group(9, "auto", 30, 10)
	group(12, "auto", 30, 20)
	g := directRig(t, fw)
	if err := g.r.similarityPass(context.Background(), "test"); err != nil {
		t.Fatal(err)
	}
	calls := fw.callsOf("ProposeMerges")
	if len(calls) != 1 {
		t.Fatalf("%d ProposeMerges calls", len(calls))
	}
	var proposed [][2]int64
	for _, raw := range calls[0].args["merges"].([]any) {
		m := raw.(map[string]any)
		a, b := int64(m["person_a"].(float64)), int64(m["person_b"].(float64))
		if m["score"].(float64) < float64(DefaultMergeThreshold) {
			t.Errorf("proposed below the threshold: %v", m)
		}
		proposed = append(proposed, [2]int64{a, b})
	}
	sort.Slice(proposed, func(i, j int) bool { return proposed[i][0] < proposed[j][0] })
	want := [][2]int64{{1, 2}, {6, 7}}
	if !reflect.DeepEqual(proposed, want) {
		t.Fatalf("proposed %v, want %v", proposed, want)
	}
	if len(fw.merges) != 1 || fw.merges[0]["from"] != int64(2) || fw.merges[0]["into"] != int64(1) {
		t.Fatalf("merges applied: %v", fw.merges)
	}
	// The mirror knows: the faces of person 2 are person 1's.
	for _, f := range fw.liveFaces() {
		if f.photo >= 20 && f.photo < 26 {
			mf, ok := g.r.mir.Get(f.id)
			if !ok || mf.Person != 1 {
				t.Errorf("the mirror has face %d in person %d, want 1", f.id, mf.Person)
			}
		}
	}
	if g.r.merges.applied != 1 || g.r.merges.refused["hidden"] != 1 {
		t.Errorf("counts %+v", g.r.merges)
	}
	// A pair the Worker refused is not proposed again, nor is an ambiguous one.
	if err := g.r.similarityPass(context.Background(), "again"); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("ProposeMerges")); n != 1 {
		t.Errorf("%d ProposeMerges calls after a second pass: refused pairs and ambiguous ones are not repeated", n)
	}
	// The list sent after the merge has no pair with the person who went.
	last := fw.callsOf("SimilarityReplace")
	for _, raw := range last[len(last)-1].args["pairs"].([]any) {
		p := raw.(map[string]any)
		if p["person_a"] == 2.0 || p["person_b"] == 2.0 {
			t.Errorf("a pair with the merged-away person: %v", p)
		}
	}
}

func TestNoMergesWhenTheOwnerTurnedThemOff(t *testing.T) {
	fw := newFake(t)
	for p, first := range map[int64]int{1: 0, 2: 10} {
		fw.addPerson(p)
		for i := 0; i < 6; i++ {
			fw.addFace(p*10+int64(i), p, "auto", vec(0, first+i))
		}
	}
	fw.mutate(func() { fw.noMerge = true })
	g := directRig(t, fw)
	g.r.setHints(false, false) // what the Worker's last Claim said
	if err := g.r.similarityPass(context.Background(), "test"); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("ProposeMerges")); n != 0 {
		t.Fatalf("%d ProposeMerges calls with auto_merge off", n)
	}
	if n := len(fw.callsOf("SimilarityReplace")); n == 0 {
		t.Fatal("the similarity list is still kept")
	}
}

func TestYieldToGamesGivesBackWhatIsHeldAndResumes(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 3; id++ {
		fw.addFacesPhoto(id)
	}
	proc := t.TempDir()
	det := &fakeDet{per: 1, gate: make(chan struct{}), entered: make(chan struct{}, 10)}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, Workers: 1, Batch: 3, YieldToGames: true, GameProc: proc, GamePoll: 20 * time.Millisecond})
	g.start()
	<-det.entered
	// A game starts: Steam's reaper appears.
	if err := os.MkdirAll(filepath.Join(proc, "4242"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proc, "4242", "cmdline"), []byte("reaper\x00SteamLaunch\x00AppId=1245620\x00--\x00/game\x00"), 0o644); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the runner noticing the game", func() bool { return g.r.playing.Load() })
	close(det.gate)
	eventually(t, "the claims being given back", func() bool { return len(fw.callsOf("Release")) > 0 })
	for id := int64(1); id <= 3; id++ {
		id := id
		eventually(t, "no try is left counted", func() bool { return fw.photo(id).tries["faces"] == 0 })
		if fw.photo(id).state["faces"] != "pending" {
			t.Errorf("photo %d was finished during a game", id)
		}
	}
	claims := len(fw.callsOf("Claim"))
	fw.wake()
	time.Sleep(300 * time.Millisecond)
	if n := len(fw.callsOf("Claim")); n != claims {
		t.Fatalf("%d claims were made during the game", n-claims)
	}
	if len(fw.callsOf("Fail")) != 0 {
		t.Error("a Fail during the game")
	}
	// The game ends.
	os.RemoveAll(filepath.Join(proc, "4242"))
	eventually(t, "the work done after the game", func() bool {
		for id := int64(1); id <= 3; id++ {
			if fw.photo(id).state["faces"] != "done" {
				return false
			}
		}
		return true
	})
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
	for id := int64(1); id <= 3; id++ {
		if fw.photo(id).tries["faces"] != 1 {
			t.Errorf("photo %d: %d tries; a claim given back is not a try", id, fw.photo(id).tries["faces"])
		}
	}
}

func TestGameDetection(t *testing.T) {
	root := t.TempDir()
	proc := func(pid, cmdline string) {
		t.Helper()
		os.MkdirAll(filepath.Join(root, pid), 0o755)
		os.WriteFile(filepath.Join(root, pid, "cmdline"), []byte(cmdline), 0o644)
	}
	proc("1", "/sbin/init\x00")
	proc("2", "/usr/bin/steam\x00-silent\x00")
	os.MkdirAll(filepath.Join(root, "self"), 0o755)
	os.WriteFile(filepath.Join(root, "self", "cmdline"), []byte("SteamLaunch AppId=1"), 0o644)
	if gameRunning(root) {
		t.Fatal("a game was found among processes that are none")
	}
	proc("300", "reaper\x00SteamLaunch\x00AppId=1245620\x00--\x00/game/run\x00")
	if !gameRunning(root) {
		t.Fatal("the reaper of a game was not found")
	}
	if gameRunning(filepath.Join(root, "missing")) {
		t.Fatal("a game was found where there is no /proc")
	}
}

// With PullPeople (which RUNNER.md does not have yet) a named person anchors the voting although no user
// placed a face in them, and a hidden person is neither compared nor merged.
func TestNamesAndHiddenPeopleFromPullPeople(t *testing.T) {
	fw := newFake(t)
	fw.mutate(func() { fw.hasPeople = true })
	fw.addNamed(1)
	fw.addPerson(10)
	fw.addPerson(20)
	fw.addPerson(21)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "auto", vec(0, i)) // named, but a user never placed a face in her
		fw.addFace(200, 10, "auto", vec(0, 20+i))
		fw.addFace(300, 20, "auto", vec(9, i)) // two lookalike unnamed groups, one hidden
		fw.addFace(310, 21, "auto", vec(9, 20+i))
	}
	fw.mutate(func() { fw.hidden[21] = true; fw.reassignSeq = 1 })
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	for _, f := range fw.liveFaces() {
		if f.photo == 200 && f.person != 1 {
			t.Errorf("a face of a fragment of the named person did not move: %+v", f)
		}
	}
	for _, c := range fw.callsOf("ProposeMerges") {
		for _, m := range c.args["merges"].([]any) {
			if p := m.(map[string]any); p["person_a"] == 21.0 || p["person_b"] == 21.0 {
				t.Errorf("a hidden person was proposed: %v", p)
			}
		}
	}
	for _, c := range fw.callsOf("SimilarityReplace") {
		for _, raw := range c.args["pairs"].([]any) {
			if p := raw.(map[string]any); p["person_a"] == 21.0 || p["person_b"] == 21.0 {
				t.Errorf("a hidden person is in the list: %v", p)
			}
		}
	}
}

// Without PullPeople the runner says so once and carries on.
func TestAWorkerWithoutPullPeopleIsTolerated(t *testing.T) {
	fw := newFake(t)
	fw.addPerson(1)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", vec(0, i))
	}
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}})
	g.start()
	eventually(t, "a PullPeople", func() bool { return len(fw.callsOf("PullPeople")) > 0 })
	time.Sleep(100 * time.Millisecond)
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("PullPeople")); n != 1 {
		t.Errorf("%d PullPeople calls: not repeated once the Worker said it has none", n)
	}
}

func TestAFailedReassignPassIsTriedAgainAtTheNextIdle(t *testing.T) {
	fw := newFake(t)
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), g.r.det.Model())
	g.r.pendingReassign, g.r.drained = true, true
	ctx := context.Background()
	fw.mutate(func() { fw.failPull = true })
	if err := g.r.idle(ctx, ctx, nil); err == nil {
		t.Fatal("a failed pass reported no error")
	}
	if !g.r.pendingReassign {
		t.Fatal("the flag was cleared by a pass that failed")
	}
	fw.mutate(func() { fw.failPull = false })
	if err := g.r.idle(ctx, ctx, nil); err != nil {
		t.Fatal(err)
	}
	if g.r.pendingReassign {
		t.Fatal("the flag is still up after a pass that went through")
	}
}

// sweepRig has an unassigned face for each vector: a runner whose clustering window is `window` faces.
func sweepRig(t *testing.T, window int, vecs [][]float32) *rig {
	old := maxClusterFaces
	maxClusterFaces = window
	t.Cleanup(func() { maxClusterFaces = old })
	fw := newFake(t)
	for i, v := range vecs {
		fw.addFace(int64(i+1), 0, "", v)
	}
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}, ClusterAfter: 1})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), g.r.det.Model())
	return g
}

func TestAGroupAmongTheOldestUnassignedFacesIsClusteredWhenThereAreMoreThanAWindow(t *testing.T) {
	var vecs [][]float32
	for i := 0; i < 6; i++ { // a guest who appears only in the oldest photos
		vecs = append(vecs, vec(0, i))
	}
	for i := 0; i < 50; i++ { // strangers, each alone on an axis of their own
		vecs = append(vecs, vec(10+i, i))
	}
	g := sweepRig(t, 20, vecs)
	ctx := context.Background()
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatal(err)
	}
	g.r.newSinceCluster = 1
	// While photos are still coming in a pass takes the newest window only, and owes the sweep.
	if err := g.r.clusterUnassigned(ctx); err != nil {
		t.Fatal(err)
	}
	if !g.r.clusterMore {
		t.Fatal("no sweep is owed after a pass over the newest window")
	}
	for _, f := range g.fw.liveFaces() {
		if f.person >= 1000 {
			t.Fatalf("face %d was clustered before the queue drained", f.id)
		}
	}
	g.r.drained = true
	passes := 0
	for {
		passes++
		if err := g.r.clusterUnassigned(ctx); err != nil {
			t.Fatal(err)
		}
		if !g.r.clusterMore {
			break
		}
		if passes > 10 {
			t.Fatal("the sweep does not end")
		}
	}
	if passes != 3 { // 50 strangers left after the first window made the guest a person: 20, 20 and the last 10
		t.Errorf("%d passes, want 3", passes)
	}
	made := 0
	for _, f := range g.fw.liveFaces() {
		if f.person >= 1000 {
			made++
			if f.id > 6 {
				t.Errorf("face %d was clustered", f.id)
			}
		}
	}
	if made != 6 {
		t.Fatalf("%d faces clustered, want the guest's 6", made)
	}
}

func TestAFullSweepWithNothingClusteringEndsInAnIdleRunner(t *testing.T) {
	var vecs [][]float32
	for i := 0; i < 45; i++ {
		vecs = append(vecs, vec(10+i, i))
	}
	g := sweepRig(t, 20, vecs)
	ctx := context.Background()
	g.r.newSinceCluster = 1
	if err := g.r.idle(ctx, ctx, nil); err != nil { // one idle runs the whole sweep
		t.Fatal(err)
	}
	if g.r.clusterMore || g.r.newSinceCluster != 0 {
		t.Fatalf("the sweep is not over: more %v, new %d", g.r.clusterMore, g.r.newSinceCluster)
	}
	if n := len(g.fw.callsOf("PullFaces")); n == 0 {
		t.Fatal("nothing was pulled")
	}
	pulls := len(g.fw.callsOf("PullFaces"))
	for i := 0; i < 3; i++ { // later idles find nothing to do
		if err := g.r.idle(ctx, ctx, nil); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(g.fw.callsOf("PullFaces")); n != pulls {
		t.Errorf("idle pulled again %d times with nothing new", n-pulls)
	}
}

// A sibling's faces mingled into a named person's, each vouching for the others, move once a user has placed
// a face of each sibling.
func TestUserPlacedFacesSeparateMingledSiblingsAtAReassignPass(t *testing.T) {
	fw := newFake(t)
	fw.addNamed(1)
	fw.addNamed(2)
	sibling := func(seed int) []float32 { // 0.6 along Alice's axis, 0.8 along its own
		v := vec(1, seed)
		a := vec(0, seed)
		for i := range v {
			v[i] = 0.8*v[i] + 0.6*a[i]
		}
		return v
	}
	for i := 0; i < 4; i++ {
		fw.addFace(100, 1, "user", vec(0, i))
		fw.addFace(110, 2, "user", sibling(i))
	}
	var alices, bobs []*fFace
	for i := 0; i < 6; i++ {
		alices = append(alices, fw.addFace(200, 1, "auto", vec(0, 20+i)))
		bobs = append(bobs, fw.addFace(210, 1, "auto", sibling(20+i)))
	}
	fw.mutate(func() { fw.reassignSeq = 1 })
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1, MergeThreshold: 2})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	for _, f := range alices {
		if got := fw.face(f.id); got.person != 1 {
			t.Errorf("a face of the first person moved: %+v", got)
		}
	}
	for _, f := range bobs {
		if got := fw.face(f.id); got.person != 2 || got.by != "auto" {
			t.Errorf("a sibling's face stayed: %+v", got)
		}
	}
}

func representativesRig(t *testing.T, mutate func(fw *fakeWorker)) (*fakeWorker, *rig) {
	t.Helper()
	fw := newFake(t)
	fw.mutate(func() { fw.hasPeople = true })
	// Faces of one person are alike (cosine about 0.7) but not frames of one moment.
	vec := func(dir, seed int) []float32 {
		v := vec(dir, 0)
		v[300+seed] = 0.8
		var s float64
		for _, x := range v {
			s += float64(x * x)
		}
		for i := range v {
			v[i] /= float32(math.Sqrt(s))
		}
		return v
	}
	for p, first := range map[int64]int{1: 0, 2: 10, 3: 20} {
		fw.addPerson(p)
		for i := 0; i < 6; i++ {
			fw.addFace(p*10+int64(i), p, "auto", vec(int(p)*40, first+i))
		}
	}
	fw.addPerson(4) // hidden: nothing is sent for it
	for i := 0; i < 6; i++ {
		fw.addFace(40+int64(i), 4, "auto", vec(200, i))
	}
	fw.mutate(func() { fw.hidden[4] = true })
	if mutate != nil {
		fw.mutate(func() { mutate(fw) })
	}
	return fw, directRig(t, fw)
}

func TestRepresentativesAreSentForEachPersonOnceUntilTheirFacesChange(t *testing.T) {
	fw, g := representativesRig(t, nil)
	if err := g.r.similarityPass(context.Background(), "test"); err != nil {
		t.Fatal(err)
	}
	calls := fw.callsOf("Representatives")
	if len(calls) != 1 {
		t.Fatalf("%d Representatives calls", len(calls))
	}
	got := map[int64]int{}
	for _, raw := range calls[0].args["people"].([]any) {
		p := raw.(map[string]any)
		got[int64(p["person_id"].(float64))] = len(p["faces"].([]any))
		if n := len(p["core"].([]any)); n == 0 || n > 5 {
			t.Errorf("person %v has a core of %d", p["person_id"], n)
		}
	}
	if len(got) != 3 || got[1] != 6 || got[2] != 6 || got[3] != 6 {
		t.Errorf("people sent: %v, want 1, 2 and 3 with 6 faces each (4 is hidden)", got)
	}
	// Nothing changed: nothing is sent again.
	if err := g.r.similarityPass(context.Background(), "again"); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("Representatives")); n != 1 {
		t.Errorf("%d calls after a pass with no change", n)
	}
	// A face that moves changes two people, and only they are sent.
	g.r.mir.MergePerson(3, 2)
	g.r.sendRepresentatives(context.Background())
	calls = fw.callsOf("Representatives")
	if len(calls) != 2 {
		t.Fatalf("%d calls after a merge", len(calls))
	}
	people := calls[1].args["people"].([]any)
	if len(people) != 1 || people[0].(map[string]any)["person_id"] != 2.0 {
		t.Errorf("sent after the merge: %v", people)
	}
}

func TestAWorkerWithoutRepresentativesIsAskedOnce(t *testing.T) {
	fw, g := representativesRig(t, func(fw *fakeWorker) { fw.noRepresentatives = true })
	for _, why := range []string{"first", "second"} {
		if err := g.r.similarityPass(context.Background(), why); err != nil {
			t.Fatalf("%s pass: %v", why, err)
		}
	}
	if n := len(fw.callsOf("Representatives")); n != 1 {
		t.Errorf("%d Representatives calls, want 1", n)
	}
	if n := len(fw.callsOf("SimilarityReplace")); n != 2 {
		t.Errorf("%d SimilarityReplace calls: the pass should not be affected", n)
	}
}

// Faces stored by a batch that ends while a game is playing are placed by the first idle pass after it.
func TestFacesOfABatchThatEndsDuringAGameAreClusteredAfterIt(t *testing.T) {
	var vecs [][]float32
	for i := 0; i < 6; i++ {
		vecs = append(vecs, vec(0, i))
	}
	g := sweepRig(t, 20, vecs)
	ctx := context.Background()
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatal(err)
	}
	g.r.pending = []int64{1, 2, 3, 4, 5, 6}
	g.r.playing.Store(true)
	if err := g.r.afterBatch(ctx, ctx); err != nil {
		t.Fatal(err)
	}
	g.r.playing.Store(false) // the game ends
	if err := g.r.idle(ctx, ctx, nil); err != nil {
		t.Fatal(err)
	}
	for _, f := range g.fw.liveFaces() {
		if f.person < 1000 {
			t.Fatalf("face %d was left unplaced after the game", f.id)
		}
	}
}

// A failed idle pass is tried again by the loop itself, with no wake and no timer from the Worker.
func TestAFailedIdlePassIsRetriedWithoutAWake(t *testing.T) {
	var vecs [][]float32
	for i := 0; i < 6; i++ {
		vecs = append(vecs, vec(0, i))
	}
	g := sweepRig(t, 20, vecs)
	g.r.newSinceCluster = 1
	g.fw.mutate(func() { g.fw.failPullNth = 2 }) // the first is the loop's own sync; the second is the idle pass's
	g.start()
	eventually(t, "the faces clustered after the failed pass", func() bool {
		for _, f := range g.fw.liveFaces() {
			if f.person < 1000 {
				return false
			}
		}
		return true
	})
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}

// Faces proposed to people but not stored because Assign failed are owed to clustering, as faces no one proposed for are.
func TestFacesOfAFailedAssignAreOwedToClustering(t *testing.T) {
	fw := newFake(t)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", vec(0, i))
	}
	fw.addFace(101, 0, "", vec(0, 7)) // looks like person 1
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}, ClusterAfter: 1000})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), g.r.det.Model())
	ctx := context.Background()
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatal(err)
	}
	fw.mutate(func() { fw.failMethods = map[string]bool{"Assign": true} })
	g.r.pending = []int64{7}
	if err := g.r.afterBatch(ctx, ctx); err == nil {
		t.Fatal("the failed Assign was not reported")
	}
	if g.r.newSinceCluster != 1 || g.r.newSinceSim != 1 {
		t.Fatalf("owed to clustering %d and comparing %d, want 1 and 1", g.r.newSinceCluster, g.r.newSinceSim)
	}
	if len(fw.callsOf("Assign")) == 0 {
		t.Fatal("nothing was proposed")
	}
}

// A clustering or similarity pass that fails is still owed.
func TestAFailedPassIsStillOwed(t *testing.T) {
	var vecs [][]float32
	for i := 0; i < 6; i++ {
		vecs = append(vecs, vec(0, i))
	}
	g := sweepRig(t, 20, vecs)
	ctx := context.Background()
	if err := g.r.syncMirror(ctx); err != nil {
		t.Fatal(err)
	}
	g.r.newSinceCluster, g.r.newSinceSim = 3, 4
	last := time.Now().Add(-time.Hour)
	g.r.lastSimilarity = last
	g.fw.mutate(func() { g.fw.failMethods = map[string]bool{"Clusters": true} })
	if err := g.r.clusterUnassigned(ctx); err == nil {
		t.Fatal("the failed Clusters was not reported")
	}
	if g.r.newSinceCluster != 3 || !g.r.clusterMore {
		t.Fatalf("clustering: owed %d, more %v", g.r.newSinceCluster, g.r.clusterMore)
	}
	g.fw.mutate(func() { g.fw.failMethods = map[string]bool{"SimilarityReplace": true} })
	if err := g.r.similarityPass(ctx, "test"); err == nil {
		t.Fatal("the failed SimilarityReplace was not reported")
	}
	if g.r.newSinceSim != 4 || !g.r.lastSimilarity.Equal(last) {
		t.Fatalf("comparing: owed %d, last %v", g.r.newSinceSim, g.r.lastSimilarity)
	}
}
