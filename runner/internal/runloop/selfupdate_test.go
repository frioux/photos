package runloop

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	srcOld = "1111111111111111111111111111111111111111111111111111111111111111"
	srcNew = "2222222222222222222222222222222222222222222222222222222222222222"
	srcNxt = "3333333333333333333333333333333333333333333333333333333333333333"
)

// updates records what Update was asked to install and answers with its err.
type updates struct {
	mu   sync.Mutex
	ids  []string
	err  error
	gate chan struct{} // when set, Update waits for it
}

func (u *updates) update(_ context.Context, id string) error {
	u.mu.Lock()
	u.ids = append(u.ids, id)
	err, gate := u.err, u.gate
	u.mu.Unlock()
	if gate != nil {
		<-gate
	}
	return err
}

func (u *updates) got() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]string(nil), u.ids...)
}

func TestUpdatesBeforeClaimingAnythingAndEndsTheRun(t *testing.T) {
	fw := newFake(t)
	fw.source = srcNew
	fw.addFacesPhoto(1)
	up := &updates{}
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, Source: srcOld, Update: up.update})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if got := up.got(); len(got) != 1 || got[0] != srcNew {
		t.Fatalf("updates: %v", got)
	}
	if n := len(fw.callsOf("Claim")); n != 0 {
		t.Errorf("%d Claims before the update", n)
	}
	rep := fw.callsOf("Report")
	if len(rep) == 0 || rep[0].args["source"] != srcOld || rep[0].args["self_update"] != true {
		t.Fatalf("the first Report: %v", rep)
	}
	if fw.photo(1).state["faces"] == "done" {
		t.Error("work was done by the old runner")
	}
}

func TestDoesNotUpdateWhenCurrentUnknownOrNotEnabled(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg    Config
		wanted string
	}{
		"current":           {Config{Source: srcNew}, srcNew},
		"dev build":         {Config{}, srcNew},
		"worker names none": {Config{Source: srcOld}, ""},
		"not enabled":       {Config{Source: srcOld}, srcNew}, // no Update func
	} {
		t.Run(name, func(t *testing.T) {
			fw := newFake(t)
			fw.source = tc.wanted
			fw.addFacesPhoto(1)
			up := &updates{}
			cfg := tc.cfg
			cfg.Kinds, cfg.StopAfter = []string{"faces"}, 1
			if name != "not enabled" {
				cfg.Update = up.update
			}
			g := newRig(t, fw, &fakeDet{per: 1}, cfg)
			if err := g.run(); err != nil {
				t.Fatal(err)
			}
			if got := up.got(); len(got) != 0 {
				t.Errorf("updated: %v", got)
			}
			if fw.photo(1).state["faces"] != "done" {
				t.Error("the work was not done")
			}
			if rep := fw.callsOf("Report"); name == "not enabled" && len(rep) > 0 && rep[0].args["self_update"] != false {
				t.Errorf("Report: %v", rep[0].args)
			}
		})
	}
}

func TestAFailedUpdateIsReportedOnceAndWorkGoesOn(t *testing.T) {
	fw := newFake(t)
	fw.source = srcNew
	fw.addFacesPhoto(1)
	up := &updates{err: errors.New("go build: exit status 1: " + strings.Repeat("x", 1000))}
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, Source: srcOld, Update: up.update, StopAfter: 1, ReportEvery: 20 * time.Millisecond})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	if fw.photo(1).state["faces"] != "done" {
		t.Error("the old runner did not go on")
	}
	if got := up.got(); len(got) != 1 {
		t.Errorf("the same id was tried %d times", len(got))
	}
	var failed map[string]any
	for _, c := range fw.callsOf("Report") {
		if f, ok := c.args["update_failed"].(map[string]any); ok {
			failed = f
		}
	}
	if failed == nil || failed["source"] != srcNew || !strings.HasPrefix(failed["error"].(string), "go build: exit status 1") || len(failed["error"].(string)) > 300 {
		t.Errorf("the failure report: %v", failed)
	}
}

func TestANewerDeployIsTriedAfterAFailure(t *testing.T) {
	fw := newFake(t)
	fw.source = srcNew
	up := &updates{err: errors.New("no")}
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, Source: srcOld, Update: up.update})
	g.start()
	eventually(t, "the first try", func() bool { return len(up.got()) == 1 })
	fw.pushSource(srcNew) // the same id again: not tried
	time.Sleep(150 * time.Millisecond)
	if n := len(up.got()); n != 1 {
		t.Fatalf("%d tries for one id", n)
	}
	up.mu.Lock()
	up.err = nil
	up.mu.Unlock()
	fw.pushSource(srcNxt)
	select {
	case err := <-g.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the runner did not end after the update")
	}
	if got := up.got(); len(got) != 2 || got[1] != srcNxt {
		t.Errorf("tries: %v", got)
	}
}

func TestAnIdleRunnerUpdatesAtOnceWhenTheSocketPushesASource(t *testing.T) {
	fw := newFake(t)
	fw.source = srcOld
	up := &updates{}
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, Source: srcOld, Update: up.update})
	g.start()
	eventually(t, "the socket", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.accepts == 1 })
	time.Sleep(100 * time.Millisecond)
	if len(up.got()) != 0 {
		t.Fatal("updated while current")
	}
	fw.pushSource(srcNew)
	select {
	case err := <-g.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the runner did not end after the update")
	}
	if got := up.got(); len(got) != 1 || got[0] != srcNew {
		t.Errorf("updates: %v", got)
	}
}

// A deploy drops the socket, and the push with it: the id then comes with the answer to a Claim that finds nothing to do.
func TestAnIdleRunnerUpdatesWhenAnEmptyClaimNamesASource(t *testing.T) {
	fw := newFake(t)
	fw.source = srcOld
	up := &updates{}
	g := newRig(t, fw, &fakeDet{per: 1}, Config{Kinds: []string{"faces"}, Source: srcOld, Update: up.update})
	g.start()
	eventually(t, "the socket", func() bool { fw.mu.Lock(); defer fw.mu.Unlock(); return fw.accepts == 1 })
	time.Sleep(100 * time.Millisecond)
	fw.mutate(func() { fw.source = srcNew })
	fw.wake()
	select {
	case err := <-g.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the runner did not end after the update")
	}
	if got := up.got(); len(got) != 1 || got[0] != srcNew {
		t.Errorf("updates: %v", got)
	}
}

func TestABusyRunnerFinishesWhatIsInFlightBeforeUpdating(t *testing.T) {
	fw := newFake(t)
	for id := int64(1); id <= 4; id++ {
		fw.addFacesPhoto(id)
	}
	up := &updates{}
	det := &fakeDet{per: 1, gate: make(chan struct{}), entered: make(chan struct{}, 10)}
	g := newRig(t, fw, det, Config{Kinds: []string{"faces"}, Workers: 1, Batch: 2, Source: srcOld, Update: up.update})
	fw.mutate(func() { fw.source = srcOld })
	g.start()
	<-det.entered // the first batch is claimed and in flight
	fw.pushSource(srcNew)
	time.Sleep(100 * time.Millisecond)
	if len(up.got()) != 0 {
		t.Fatal("updated with items in flight")
	}
	close(det.gate)
	select {
	case err := <-g.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the runner did not end after the update")
	}
	done := 0
	for id := int64(1); id <= 4; id++ {
		if fw.photo(id).state["faces"] == "done" {
			done++
		}
	}
	if done != 2 {
		t.Errorf("%d photos done: the batch in flight should finish and no other be claimed", done)
	}
	if len(up.got()) != 1 {
		t.Errorf("updates: %v", up.got())
	}
}
