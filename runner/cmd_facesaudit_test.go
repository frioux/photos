package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"sync"
	"testing"

	"github.com/frioux/photos/runner/internal/mirror"
)

// The audit asks the Worker for faces, people and decisions and nothing else, keeps its cache in its own
// directory, and the second run asks only for what changed.
func TestFacesAuditOnlyReads(t *testing.T) {
	var mu sync.Mutex
	asked := map[string]int{}
	var since []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string
			Args   map[string]any
		}
		json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		asked[req.Method]++
		if req.Method == "PullFaces" {
			since = append(since, req.Args["since"].(string))
		}
		mu.Unlock()
		var result any
		switch req.Method {
		case "PullFaces":
			if req.Args["since"] == "" {
				e := func(id, person int64) mirror.Entry {
					at, src, by := "2019-07-04T12:34:56Z", "exif_original", "user"
					return mirror.Entry{ID: id, Photo: 7, Model: &[]string{"m@1"}[0], Person: &person, By: &by, Rejected: []int64{}, Embedding: mirror.EncodeVec(append([]float32{float32(id % 2)}, make([]float32, mirror.Dim-1)...)), TakenAt: &at, TakenSource: &src}
				}
				result = mirror.Page{Faces: []mirror.Entry{e(1, 1), e(2, 2)}, Next: "1:2"}
			} else {
				result = mirror.Page{Next: req.Args["since"].(string)}
			}
		case "PullPeople":
			result = map[string]any{"people": []any{map[string]any{"id": 1, "named": true, "hidden": false}}, "next": "1", "more": false}
		case "PullDifferent":
			result = map[string]any{"pairs": []any{}, "next": "", "more": false}
		default:
			fmt.Fprintf(w, `{"error":{"code":"invalid","message":"not for an audit: %s"}}`, req.Method)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"result": result})
	}))
	defer srv.Close()
	t.Setenv("PHOTOS_RUNNER_TOKEN", "t")
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	dir := t.TempDir()
	out := filepath.Join(dir, "out.json")
	args := []string{"-cloud", srv.URL, "-data", filepath.Join(dir, "audit"), "-model", "m@1", "-json", out, "-top", "5"}
	for i := 0; i < 2; i++ {
		if err := cmdFacesAudit(context.Background(), args); err != nil {
			t.Fatal(err)
		}
	}
	var methods []string
	for m := range asked {
		methods = append(methods, m)
	}
	sort.Strings(methods)
	if !reflect.DeepEqual(methods, []string{"PullDifferent", "PullFaces", "PullPeople"}) || !reflect.DeepEqual(since, []string{"", "1:2"}) {
		t.Fatalf("%v %v", methods, since)
	}
	var rep struct {
		Model  string
		Totals struct {
			Faces, People int
			Named         int `json:"people_named"`
		}
	}
	data, err := os.ReadFile(out)
	if err != nil || json.Unmarshal(data, &rep) != nil || rep.Model != "m@1" || rep.Totals.Faces != 2 || rep.Totals.People != 2 || rep.Totals.Named != 1 {
		t.Fatalf("%v %s", err, data)
	}
	if _, err := os.Stat(filepath.Join(dir, "audit", "faces-mirror.bin")); err != nil {
		t.Fatal(err)
	}
}
