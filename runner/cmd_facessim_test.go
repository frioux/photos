package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/frioux/photos/runner/internal/mirror"
)

// With -offline the commands read the cache and ask the Worker nothing, and with no cache they say so.
func TestOfflineReadsTheCacheAndAsksNothing(t *testing.T) {
	var asked atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { asked.Add(1) }))
	defer srv.Close()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	dir := filepath.Join(t.TempDir(), "audit")
	args := []string{"-cloud", srv.URL, "-data", dir, "-model", "m@1", "-offline"}
	if err := cmdFacesSim(context.Background(), args); err == nil {
		t.Fatal("no cache: want an error")
	}
	m, _ := mirror.Open(filepath.Join(dir, "faces-mirror.bin"), "m@1")
	for i := int64(1); i <= 6; i++ {
		v := make([]float32, mirror.Dim)
		v[0] = 1
		m.Put(mirror.Face{ID: i, Photo: i, Model: "m@1", Person: 1, By: "auto", Vec: v})
	}
	if err := m.Save(); err != nil {
		t.Fatal(err)
	}
	if err := cmdFacesSim(context.Background(), append(args, "-minsize", "3", "-samephoto", "on,off")); err != nil {
		t.Fatal(err)
	}
	if err := cmdFacesAudit(context.Background(), append(args, "-top", "3")); err != nil {
		t.Fatal(err)
	}
	if asked.Load() != 0 {
		t.Fatalf("%d calls to the Worker", asked.Load())
	}
}
