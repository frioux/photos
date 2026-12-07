package runloop

import (
	"image"
	"image/color"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

func TestFacesFlow(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 3; id++ {
		fw.addFacesPhoto(id)
	}
	det := &fakeDet{per: 2, dir: func(n int) int { return 20 + n }}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, StopAfter: 3})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	for id := int64(1); id <= 3; id++ {
		if p := fw.photo(id); p.state["faces"] != "done" || p.model != "buffalo_l@test" {
			t.Errorf("photo %d: %v %q", id, p.state, p.model)
		}
	}
	live := fw.liveFaces()
	if len(live) != 6 {
		t.Fatalf("%d faces stored", len(live))
	}
	for _, f := range live {
		if fw.crops[f.id] == nil {
			t.Errorf("face %d has no crop", f.id)
		}
	}
	// The box is the top-left corner and size, fractions of the image.
	sf := fw.callsOf("StoreFaces")[0].args
	box := sf["faces"].([]any)[0].(map[string]any)["box"].(map[string]any)
	if box["x"].(float64) < 0.099 || box["w"].(float64) < 0.199 || box["w"].(float64) > 0.201 {
		t.Errorf("box %v", box)
	}
	if m, _ := mirror.Open(filepath.Join(g.r.cfg.DataDir, "faces-mirror.bin"), "buffalo_l@test"); m.Len() != 6 {
		t.Errorf("the cache holds %d faces", m.Len())
	}
	reports := fw.callsOf("Report")
	if len(reports) == 0 || len(reports) > 2 {
		t.Fatalf("%d reports", len(reports))
	}
	if r := reports[0].args; !reflect.DeepEqual(r["kinds"], []any{"faces"}) || r["models"].(map[string]any)["faces"] != "buffalo_l@test" {
		t.Errorf("report %v", r)
	}
	if entries, _ := os.ReadDir(filepath.Join(g.r.cfg.DataDir, "tmp")); len(entries) != 0 {
		t.Errorf("left %d temporary files", len(entries))
	}
}

func TestRenderUploadsAndFailures(t *testing.T) {
	heic, err := os.ReadFile("../../testdata/iphone12pro_greyhounds.heic")
	if err != nil {
		t.Fatal(err)
	}
	fw := newFake(t)
	fw.addRenderPhoto(1, heic)
	fw.addRenderPhoto(2, []byte("this is not an image"))
	fw.addRenderPhoto(3, testJPEG(50, 50))
	fw.mutate(func() { fw.failStatus[3] = 503 })
	fw.addRenderPhoto(4, testJPEG(50, 50))
	fw.mutate(func() { fw.failStatus[4] = 404 })
	g := newRig(t, fw, nil, Config{Kinds: []string{"render"}, StopAfter: 4})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["render"] != "done" || p.thumb != "done" {
		t.Fatalf("%v %v", p.state, p.thumb)
	}
	fin := p.meta
	if fin["exif_original"] != "2023-09-28T09:44:03" || fin["exif_digitized"] != "2023-09-28T09:44:03" || fin["exif_modified"] != "2023-09-28T09:44:03" || fin["exif_offset"] != "+02:00" || fin["taken_at"] != nil || fin["width"] != 3024.0 || fin["height"] != 4032.0 || fin["lat"] == nil || fin["lon"] == nil {
		t.Errorf("finish args %v", fin)
	}
	for _, size := range []string{"lg", "sm"} {
		if fw.thumbVer[p.dropbox+"/"+size] != "v1" {
			t.Errorf("%s not uploaded for the claimed version", size)
		}
	}
	fails := map[int64]map[string]any{}
	for _, c := range fw.callsOf("Fail") {
		fails[int64(c.args["photo_id"].(float64))] = c.args
	}
	if len(fails) != 3 {
		t.Fatalf("failures %v", fails)
	}
	if fails[2]["permanent"] != true || fw.photo(2).state["render"] != "failed" {
		t.Errorf("a corrupt file is permanent: %v", fails[2])
	}
	if fails[3]["permanent"] != false || fw.photo(3).state["render"] != "pending" {
		t.Errorf("a 503 is temporary: %v", fails[3])
	}
	if fails[4]["permanent"] != true {
		t.Errorf("a 404 is permanent: %v", fails[4])
	}
	for _, id := range []int64{2, 3, 4} {
		if e := fails[id]["error"].(string); containsSecret(e) {
			t.Errorf("the error leaks the link: %s", e)
		}
	}
	if entries, _ := os.ReadDir(filepath.Join(g.r.cfg.DataDir, "tmp")); len(entries) != 0 {
		t.Errorf("left %d downloads", len(entries))
	}
}

func containsSecret(s string) bool { return len(s) > 0 && (indexOf(s, "secret=abc") >= 0) }

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

func TestStaleResultsAreDropped(t *testing.T) {
	fw := newFake(t)
	fw.addFacesPhoto(1)
	fw.mutate(func() { fw.conflictStore[1] = true })
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("Fail")); n != 0 {
		t.Errorf("a conflict is not retried or failed: %d Fail calls", n)
	}
	if n := len(fw.callsOf("Finish")); n != 0 {
		t.Errorf("%d Finish calls", n)
	}
}

func TestLeaseThatRanOutBeforeTheStartIsGivenBackNotBurned(t *testing.T) {
	fw := newFake(t)
	p := fw.addFacesPhoto(1)
	fw.mutate(func() { p.lease = 1 }) // the lease is over when the item arrives
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if len(fw.callsOf("StoreFaces")) != 0 || len(fw.callsOf("Fail")) != 0 {
		t.Fatal("an item whose lease ran out was worked on or failed")
	}
	if n := len(fw.callsOf("Release")); n != 1 {
		t.Fatalf("%d Release calls", n)
	}
	if tries := fw.photo(1).tries["faces"]; tries != 0 {
		t.Fatalf("the claim was counted as a try: %d", tries)
	}
	fw.mutate(func() { p.lease = 0 })
	g = newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if fin := fw.callsOf("Finish"); len(fin) != 1 || fin[0].args["attempt"] != 1.0 {
		t.Fatalf("after a Release the next claim has the same attempt: %v", fin)
	}
	if fw.photo(1).state["faces"] != "done" {
		t.Fatal("not done")
	}
}

func TestMirrorPagesAndGoneMarkers(t *testing.T) {
	fw := newFake(t)
	var ids []int64
	for i := 0; i < 1200; i++ {
		ids = append(ids, fw.addFace(int64(i+1), 0, "", vec(i%50, i)).id)
	}
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}})
	g.r.mir, _ = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), "buffalo_l@test")
	if err := g.r.syncMirror(t.Context()); err != nil {
		t.Fatal(err)
	}
	if g.r.mir.Len() != 1200 {
		t.Fatalf("%d faces", g.r.mir.Len())
	}
	pulls := fw.callsOf("PullFaces")
	if len(pulls) != 3 || pulls[0].args["embeddings"] != true || pulls[0].args["since"] != "" || pulls[1].args["since"] == "" {
		t.Fatalf("pulls %v", pulls)
	}
	// Faces go away, a user moves one and rejects another.
	fw.mutate(func() {
		fw.rev++
		for _, id := range ids[:5] {
			fw.faces[id].gone, fw.faces[id].vec, fw.faces[id].rev = true, nil, fw.rev
		}
		fw.people[7] = true
		fw.rev++
		fw.faces[ids[10]].person, fw.faces[ids[10]].by, fw.faces[ids[10]].rev = 7, "user", fw.rev
		fw.faces[ids[11]].by, fw.faces[ids[11]].rejected, fw.faces[ids[11]].rev = "user", map[int64]bool{7: true}, fw.rev
	})
	if err := g.r.syncMirror(t.Context()); err != nil {
		t.Fatal(err)
	}
	if g.r.mir.Len() != 1195 {
		t.Fatalf("%d faces after the gone markers", g.r.mir.Len())
	}
	if _, ok := g.r.mir.Get(ids[0]); ok {
		t.Fatal("a gone face is still held")
	}
	moved, _ := g.r.mir.Get(ids[10])
	rej, _ := g.r.mir.Get(ids[11])
	if moved.Person != 7 || moved.By != "user" || rej.Person != 0 || rej.By != "user" || !reflect.DeepEqual(rej.Rejected, []int64{7}) || len(moved.Vec) != 512 {
		t.Fatalf("%+v %+v", moved, rej)
	}
	pulls = fw.callsOf("PullFaces")
	if last := pulls[len(pulls)-1]; last.args["embeddings"] != false {
		t.Fatalf("an incremental pull asks for no vectors: %v", last.args)
	}
	// A restart pulls only what changed since the cache was written.
	if err := g.r.mir.Save(); err != nil {
		t.Fatal(err)
	}
	fw.mutate(func() {
		fw.rev++
		fw.faces[ids[20]].person, fw.faces[ids[20]].by, fw.faces[ids[20]].rev = 7, "auto", fw.rev
	})
	g2 := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"faces"}, DataDir: g.r.cfg.DataDir})
	var note string
	g2.r.mir, note = mirror.Open(filepath.Join(g.r.cfg.DataDir, "m.bin"), "buffalo_l@test")
	if note != "" || g2.r.mir.Len() != 1195 {
		t.Fatalf("%q %d", note, g2.r.mir.Len())
	}
	before := len(fw.callsOf("PullFaces"))
	if err := g2.r.syncMirror(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("PullFaces")) - before; n != 1 {
		t.Fatalf("the resumed mirror needed %d pulls", n)
	}
	if f, _ := g2.r.mir.Get(ids[20]); f.Person != 7 {
		t.Fatal("the change since the watermark was missed")
	}
}

func ids(fs []mirror.Face) []int64 {
	var out []int64
	for _, f := range fs {
		out = append(out, f.ID)
	}
	return out
}

func assignedFaces(c fCall) []int64 {
	var out []int64
	for _, a := range c.args["assignments"].([]any) {
		out = append(out, int64(a.(map[string]any)["face_id"].(float64)))
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func TestNewFacesAreAssignedByTheirNeighbours(t *testing.T) {
	fw := newFake(t)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", vec(0, i))
	}
	fw.addPerson(1)
	fw.addFacesPhoto(1)
	fw.addFacesPhoto(2)
	// The first photo's face looks like person 1, the second like nobody.
	det := &fakeDet{per: 1, dir: func(n int) int { return []int{0, 30}[n] }}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, StopAfter: 2, Batch: 1, ClusterAfter: 1000})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	var near, far *fFace
	for _, f := range fw.liveFaces() {
		if f.photo == 1 {
			near = f
		}
		if f.photo == 2 {
			far = f
		}
	}
	if near.person != 1 || near.by != "auto" {
		t.Errorf("near %+v", near)
	}
	if far.person != 0 || far.by != "" {
		t.Errorf("far %+v", far)
	}
	if n := len(fw.callsOf("Assign")); n != 1 {
		t.Errorf("%d Assign calls", n)
	}
	if n := len(fw.callsOf("Clusters")); n != 0 {
		t.Errorf("%d Clusters calls for two photos", n)
	}
}

func TestReassignPassFollowsTheRules(t *testing.T) {
	fw := newFake(t)
	for p := int64(1); p <= 3; p++ {
		fw.addPerson(p)
	}
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", vec(0, i)) // person 1: axis 0
		fw.addFace(101, 2, "auto", vec(1, i)) // person 2: axis 1
		fw.addFace(102, 3, "user", vec(2, i)) // person 3: axis 2
	}
	// Faces the pass looks at and decides about.
	wrongAuto := fw.addFace(1, 2, "auto", vec(0, 50))        // auto-assigned to 2, looks like 1: moves
	lonely := fw.addFace(2, 0, "", vec(2, 51))               // unassigned, looks like 3: assigned
	stranger := fw.addFace(3, 0, "", vec(40, 52))            // looks like nobody: left
	mixed := fw.addFace(4, 0, "", mix(vec(4, 0), vec(5, 0))) // between two people: no consensus
	userHas := fw.addFace(5, 3, "user", vec(0, 53))          // a user put it with 3: never touched
	rejected := fw.addFace(6, 0, "user", vec(1, 54))         // a user said it is not 2: never proposed
	rejected.rejected[2] = true
	fw.addPerson(4)
	fw.addPerson(5)
	for i := 0; i < 3; i++ {
		fw.addFace(103, 4, "user", vec(4, i))
		fw.addFace(104, 5, "user", vec(5, i))
	}
	// Unassigned faces that form a group of their own.
	var group []int64
	for i := 0; i < 8; i++ {
		group = append(group, fw.addFace(200+int64(i), 0, "", vec(60, i)).id)
	}
	fw.mutate(func() { fw.reassignSeq = 1 })

	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if fw.reassignDone != 1 {
		t.Fatal("the pass was not finished")
	}
	assign := fw.callsOf("Assign")
	if len(assign) != 1 {
		t.Fatalf("%d Assign calls", len(assign))
	}
	got := assignedFaces(assign[0])
	want := []int64{wrongAuto.id, lonely.id}
	sort.Slice(want, func(i, j int) bool { return want[i] < want[j] })
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("proposed %v, want %v (stranger %d, mixed %d, user %d, rejected %d)", got, want, stranger.id, mixed.id, userHas.id, rejected.id)
	}
	if fw.face(wrongAuto.id).person != 1 || fw.face(lonely.id).person != 3 {
		t.Error("not applied")
	}
	if fw.face(userHas.id).person != 3 || fw.face(rejected.id).person != 0 {
		t.Error("a user's decision was overridden")
	}
	cl := fw.callsOf("Clusters")
	if len(cl) != 1 {
		t.Fatalf("%d Clusters calls", len(cl))
	}
	groups := cl[0].args["groups"].([]any)
	if len(groups) != 1 || len(groups[0].([]any)) != len(group) {
		t.Fatalf("groups %v", groups)
	}
	for _, id := range group {
		if f := fw.face(id); f.person < 1000 || f.by != "auto" {
			t.Errorf("face %d not clustered: %+v", id, f)
		}
	}
	if fw.face(stranger.id).person != 0 {
		t.Error("a stranger was assigned")
	}
}

func mix(a, b []float32) []float32 {
	out := make([]float32, len(a))
	var s float64
	for i := range a {
		out[i] = a[i] + b[i]
		s += float64(out[i] * out[i])
	}
	n := float32(sqrt(s))
	for i := range out {
		out[i] /= n
	}
	return out
}

func sqrt(x float64) float64 {
	z := x / 2
	for i := 0; i < 50; i++ {
		z = (z + x/z) / 2
	}
	return z
}

func TestClustersRunWhenNewFacesHaveAccumulatedAndNothingIsClaimable(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 6; id++ {
		fw.addFacesPhoto(id)
	}
	det := &fakeDet{per: 1, dir: func(int) int { return 70 }}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, ClusterAfter: 5})
	g.start()
	eventually(t, "a cluster", func() bool { return len(fw.callsOf("Clusters")) == 1 })
	eventually(t, "faces in the mirror", func() bool {
		u := g.r.mir.Unassigned()
		return len(u) == 0
	})
	made := 0
	for _, f := range fw.liveFaces() {
		if f.person >= 1000 {
			made++
		}
	}
	if made != 6 {
		t.Fatalf("%d faces clustered", made)
	}
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}

func TestSocketWakeAndNextAtNeverPoll(t *testing.T) {
	fw := newFake(t)
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}})
	g.start()
	eventually(t, "the socket", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.accepts == 1 })
	time.Sleep(150 * time.Millisecond)
	claims := len(fw.callsOf("Claim"))
	time.Sleep(400 * time.Millisecond)
	if n := len(fw.callsOf("Claim")); n != claims || claims > 3 {
		t.Fatalf("idle claims went from %d to %d: polling", claims, n)
	}
	// A wake brings work.
	fw.addFacesPhoto(1)
	fw.wake()
	eventually(t, "the woken claim", func() bool { return fw.photo(1).state["faces"] == "done" })
	fw.mutate(func() { fw.rpcWS = 0 })
	// next_at brings work that was waiting for time, with no wake.
	p := fw.addFacesPhoto(2)
	fw.mutate(func() { p.after["faces"] = time.Now().UnixMilli() + 300 })
	fw.wake()
	eventually(t, "the claim at next_at", func() bool { return fw.photo(2).state["faces"] == "done" })
	fw.mu.Lock()
	ws, http := fw.rpcWS, fw.rpcHTTP
	fw.mu.Unlock()
	if ws == 0 {
		t.Error("calls did not go over the socket")
	}
	_ = http
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}

func TestReconnectAfterTheSocketDrops(t *testing.T) {
	fw := newFake(t)
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}})
	g.start()
	eventually(t, "the socket", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.accepts == 1 })
	claims := len(fw.callsOf("Claim"))
	fw.dropSockets()
	eventually(t, "a second connection", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.accepts == 2 })
	eventually(t, "a Claim after the reconnect", func() bool { return len(fw.callsOf("Claim")) > claims })
	fw.addFacesPhoto(1)
	fw.wake()
	eventually(t, "work over the new socket", func() bool { return fw.photo(1).state["faces"] == "done" })
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}

func TestFallsBackToHTTPWithoutASocket(t *testing.T) {
	fw := newFake(t)
	fw.noSocket = true
	fw.addFacesPhoto(1)
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	fw.mu.Lock()
	defer fw.mu.Unlock()
	if fw.rpcWS != 0 || fw.rpcHTTP < 5 || fw.photos[1].state["faces"] != "done" {
		t.Fatalf("ws %d http %d", fw.rpcWS, fw.rpcHTTP)
	}
}

func TestLongPollsForWakesWhileTheSocketIsDown(t *testing.T) {
	fw := newFake(t)
	fw.noSocket = true
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}})
	g.start()
	eventually(t, "an idle runner polling", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.waits > 0 })
	fw.addFacesPhoto(1)
	fw.wake()
	eventually(t, "work found through the long poll", func() bool { return fw.photo(1).state["faces"] == "done" })
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
}

func TestNeverLongPollsWhileTheSocketIsUp(t *testing.T) {
	fw := newFake(t)
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}})
	g.start()
	eventually(t, "the socket", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.accepts == 1 })
	time.Sleep(300 * time.Millisecond)
	fw.addFacesPhoto(1)
	fw.wake()
	eventually(t, "work over the socket", func() bool { return fw.photo(1).state["faces"] == "done" })
	fw.mu.Lock()
	waits := fw.waits
	fw.mu.Unlock()
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
	if waits != 0 {
		t.Fatalf("%d long polls with the socket up", waits)
	}
}

func TestLongPollBacksOffWhenTheWorkerRefusesIt(t *testing.T) {
	fw := newFake(t)
	fw.noSocket = true
	fw.waitStatus = 404 // an older Worker
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}})
	g.start()
	time.Sleep(600 * time.Millisecond)
	fw.mu.Lock()
	waits := fw.waits
	fw.mu.Unlock()
	if err := g.stop(); err != nil {
		t.Fatal(err)
	}
	// The rig's backoff doubles from 10 ms to a 40 ms cap: about 15 polls in 600 ms, not 60.
	if waits < 2 || waits > 25 {
		t.Fatalf("%d polls in 600 ms", waits)
	}
}

func TestRefusedMetadataStillFinishesTheRender(t *testing.T) {
	heic, err := os.ReadFile("../../testdata/iphone12pro_greyhounds.heic")
	if err != nil {
		t.Fatal(err)
	}
	fw := newFake(t)
	fw.refuseMeta = true
	fw.addRenderPhoto(1, heic)
	g := newRig(t, fw, nil, Config{Kinds: []string{"render"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["render"] != "done" || p.meta["exif_original"] != nil || p.meta["exif_offset"] != nil || p.meta["width"] != nil || p.meta["lat"] != nil || len(fw.callsOf("Finish")) != 2 {
		t.Fatalf("%v %v", p.state, p.meta)
	}
}

func TestAPanicIsAFailedPhotoNotADeadRunner(t *testing.T) {
	fw := newFake(t)
	fw.addFacesPhoto(1)
	g := newRig(t, fw, &fakeDet{per: 1, boom: true}, Config{Kinds: []string{"faces"}, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	fails := fw.callsOf("Fail")
	if len(fails) != 1 || fails[0].args["permanent"] != false || !strings.Contains(fails[0].args["error"].(string), "panic: corrupt") {
		t.Fatalf("%v", fails)
	}
}

func TestPlausibleTimeStopsAtTheWorkersBound(t *testing.T) {
	now := time.Now().UTC()
	if !plausibleTime(now.Add(12 * time.Hour).Format("2006-01-02T15:04:05")) {
		t.Error("12 hours ahead is accepted by the Worker")
	}
	if plausibleTime(now.Add(30 * time.Hour).Format("2006-01-02T15:04:05")) {
		t.Error("30 hours ahead is refused by the Worker")
	}
}

func TestShutdownFinishesWhatIsInFlightAndGivesBackTheRest(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 4; id++ {
		fw.addFacesPhoto(id)
	}
	det := &fakeDet{per: 1, gate: make(chan struct{}), entered: make(chan struct{}, 10)}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, Workers: 2, Batch: 4})
	g.start()
	<-det.entered // one photo is being detected, a second waits for the model, two are not started
	g.cancel()
	close(det.gate)
	select {
	case err := <-g.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("did not stop")
	}
	done := 0
	for id := int64(1); id <= 4; id++ {
		if fw.photo(id).state["faces"] == "done" {
			done++
		}
	}
	if done != 2 {
		t.Errorf("%d photos finished, want the 2 in flight", done)
	}
	if n := len(fw.callsOf("Fail")); n != 0 {
		t.Errorf("%d Fail calls: abandoned items are given back, not failed", n)
	}
	rel := fw.callsOf("Release")
	if len(rel) != 1 || len(rel[0].args["items"].([]any)) != 2 {
		t.Fatalf("Release calls: %v", rel)
	}
	for id := int64(1); id <= 4; id++ {
		want := 1
		if fw.photo(id).state["faces"] != "done" {
			want = 0
		}
		if tries := fw.photo(id).tries["faces"]; tries != want {
			t.Errorf("photo %d: %d tries, want %d (an item given back is not a try)", id, tries, want)
		}
	}
}

func TestReindexIsDeliberate(t *testing.T) {
	for _, flag := range []bool{false, true} {
		fw := newFake(t)
		fw.requeued = 3
		fw.addFacesPhoto(1)
		g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, StopAfter: 1, ReindexFaces: flag})
		if err := g.run(); err != nil {
			t.Fatal(err)
		}
		calls := fw.callsOf("RequeueFaces")
		if !flag && len(calls) != 0 {
			t.Fatal("RequeueFaces was called without the flag")
		}
		if flag && (len(calls) != 1 || calls[0].args["model"] != "buffalo_l@test") {
			t.Fatalf("%v", calls)
		}
	}
}

// Faces made by another model stay in the mirror but are never compared with the runner's: a new
// face looks exactly like a user's person of the old model and is still not assigned to it.
func TestFacesOfAnotherModelAreNeverCompared(t *testing.T) {
	fw := newFake(t)
	fw.addPerson(1)
	for i := 0; i < 6; i++ {
		f := fw.addFace(100, 1, "user", vec(0, i))
		fw.mutate(func() { f.model = "old@1" })
	}
	fw.addFacesPhoto(1)
	g := newRig(t, fw, &fakeDet{per: 1, dir: func(int) int { return 0 }}, Config{Kinds: []string{"faces"}, StopAfter: 1, ClusterAfter: 1000})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.callsOf("Assign")); n != 0 {
		t.Fatalf("%d Assign calls: a face was matched against another model's", n)
	}
	if g.r.mir.Foreign() != 6 || g.r.mir.Len() != 7 {
		t.Fatalf("the mirror holds %d faces, %d of another model", g.r.mir.Len(), g.r.mir.Foreign())
	}
	for _, f := range fw.liveFaces() {
		if f.photo == 1 && f.person != 0 {
			t.Fatalf("assigned: %+v", f)
		}
	}
	// With the old faces gone (their photos done again) the same face has something to match.
	fw.mutate(func() {
		fw.rev++
		for _, f := range fw.faces {
			if f.model == "old@1" {
				f.model = "buffalo_l@test"
				f.rev = fw.rev
			}
		}
	})
	g2 := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1, DataDir: g.r.cfg.DataDir})
	fw.mutate(func() { fw.reassignSeq = 1 })
	if err := g2.run(); err != nil {
		t.Fatal(err)
	}
	for _, f := range fw.liveFaces() {
		if f.photo == 1 && f.person != 1 {
			t.Fatalf("not assigned once the models agree: %+v", f)
		}
	}
}

func TestStopAfterClaimsNoMoreThanItsLimit(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 10; id++ {
		fw.addFacesPhoto(id)
	}
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, StopAfter: 5, Batch: 3})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if n := len(fw.liveFaces()); n != 5 {
		t.Fatalf("%d photos processed", n)
	}
}

// The Worker refuses a score outside -1..1, and the dot product of two copies of one unit vector can come
// out a hair over 1 in float32.
func TestAScoreIsClampedToWhatTheWorkerAccepts(t *testing.T) {
	var v []float32
	for seed := 0; seed < 300 && v == nil; seed++ {
		if c := vec(0, seed); cluster.Dot(c, c) > 1 {
			v = c
		}
	}
	if v == nil {
		t.Skip("no unit vector here has a self dot product over 1")
	}
	fw := newFake(t)
	fw.addPerson(1)
	for i := 0; i < 6; i++ {
		fw.addFace(100, 1, "user", v)
	}
	fw.addFace(1, 0, "", v)
	fw.mutate(func() { fw.reassignSeq = 1 })
	g := newRig(t, fw, &fakeDet{}, Config{Kinds: []string{"reassign"}, StopAfter: 1, MergeThreshold: 2})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if fw.reassignDone != 1 || len(fw.callsOf("Fail")) != 0 {
		t.Fatalf("the pass failed: done %d, %d Fail calls", fw.reassignDone, len(fw.callsOf("Fail")))
	}
}

// A picture format whose decoder panics after its header reads fine, as a corrupt HEIC or TIFF can.
func init() {
	image.RegisterFormat("panicfmt", "PANICFMT", func(io.Reader) (image.Image, error) { panic("corrupt picture") },
		func(io.Reader) (image.Config, error) {
			return image.Config{ColorModel: color.RGBAModel, Width: 10, Height: 10}, nil
		})
}

func TestADecoderPanicDoesNotLeakTheRenderSlot(t *testing.T) {
	fw := newFake(t)
	const bad = 5 // more than the semaphore's capacity
	for id := int64(1); id <= bad; id++ {
		fw.addRenderPhoto(id, []byte("PANICFMT"))
	}
	fw.addRenderPhoto(bad+1, testJPEG(50, 50))
	g := newRig(t, fw, nil, Config{Kinds: []string{"render"}, Workers: 3, StopAfter: bad + 1}) // two slots
	if err := g.run(); err != nil {                                                            // fails the test if the runner never finishes
		t.Fatal(err)
	}
	if p := fw.photo(bad + 1); p.state["render"] != "done" {
		t.Fatalf("the normal photo after the panics: %v", p.state)
	}
}
