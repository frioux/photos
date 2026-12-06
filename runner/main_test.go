package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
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
