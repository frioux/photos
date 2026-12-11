package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/frioux/photos/runner/internal/models"
)

func TestParseAllowsFlagsAnywhere(t *testing.T) {
	var c common
	fs := newFlags("x", &c)
	top := fs.Int("top", 1, "")
	pos, err := parse(fs, []string{"dir", "-top", "5", "a query"})
	if err != nil || *top != 5 || !reflect.DeepEqual(pos, []string{"dir", "a query"}) {
		t.Fatalf("%v %v %v", err, *top, pos)
	}
}

func TestClaimFlagsMatchTheWorkersBounds(t *testing.T) {
	for _, c := range []struct {
		batch, lease, workers int
		ok                    bool
	}{{8, 900, 3, true}, {1, 60, 1, true}, {100, 3600, 3, true}, {0, 900, 3, false}, {101, 900, 3, false}, {8, 59, 3, false}, {8, 3601, 3, false}, {8, 900, 0, false}, {8, 900, -1, false}} {
		if err := checkClaimFlags(c.batch, c.lease, c.workers); (err == nil) != c.ok {
			t.Errorf("batch %d lease %d workers %d: %v", c.batch, c.lease, c.workers, err)
		}
	}
	if err := cmdRun(context.Background(), []string{"-lease", "30"}); err == nil || !strings.Contains(err.Error(), "-lease 30") {
		t.Errorf("-lease 30 should be refused at parse time: %v", err)
	}
}

func TestSplitList(t *testing.T) {
	if got := splitList(" a, b ,,c "); !reflect.DeepEqual(got, []string{"a", "b", "c"}) {
		t.Fatal(got)
	}
}

func TestModelsListRuns(t *testing.T) {
	if err := cmdModels(context.Background(), []string{"-data-dir", t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if err := cmdModels(context.Background(), []string{"-data-dir", t.TempDir(), "bogus"}); err == nil {
		t.Fatal("unknown action should fail")
	}
}

func TestFacesEvalEndToEnd(t *testing.T) {
	st := &models.Store{Dir: models.DefaultDir()}
	set, _ := models.Lookup("buffalo_l")
	if !st.Present(set) {
		t.Skipf("buffalo_l not present in %s; fetch with: go run . models download buffalo_l", st.Dir)
	}
	out := filepath.Join(t.TempDir(), "eval.json")
	err := cmdFacesEval(context.Background(), []string{"-data-dir", st.Dir, "-models", "buffalo_l", "-min-cluster", "2", "-json", out, "testdata/faces"})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(out)
	var got evalOutput
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	m := got.Models[0]
	if got.Images != 12 || m.People != 4 || m.Faces != 12 || m.Top1.Accuracy != 1 || m.Clusters.Purity != 1 || m.Version == "" || m.Same.Mean < m.Diff.Mean+0.4 {
		t.Fatalf("%+v", m)
	}
}

func TestKindsWithoutFfmpegLeaveVideoOutAndSayWhy(t *testing.T) {
	var logs strings.Builder
	log := slog.New(slog.NewTextHandler(&logs, nil))
	kinds := []string{"render", "video", "locate", "faces", "reassign"}
	if got := kindsWithTools(kinds, func() error { return errors.New("ffmpeg not found on PATH: install it") }, log); !reflect.DeepEqual(got, []string{"render", "faces", "reassign"}) {
		t.Errorf("without ffmpeg: %v", got)
	}
	if !strings.Contains(logs.String(), "install it") || strings.Count(logs.String(), "\n") != 1 || !reflect.DeepEqual(kinds, []string{"render", "video", "locate", "faces", "reassign"}) {
		t.Errorf("one line was expected, and the caller's list left alone: %q %v", logs.String(), kinds)
	}
	if got := kindsWithTools(kinds, func() error { return nil }, log); !reflect.DeepEqual(got, kinds) {
		t.Errorf("with ffmpeg: %v", got)
	}
	// Nothing is asked of ffmpeg when video is not wanted.
	if got := kindsWithTools([]string{"render"}, func() error { t.Error("checked"); return nil }, log); len(got) != 1 {
		t.Errorf("%v", got)
	}
}
