package pipeline

import (
	"context"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestExpand(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "sub"), 0o755)
	for _, f := range []string{"b.JPG", "a.png", "sub/c.heic", "notes.txt", ".hidden.jpg", "d.cr3"} {
		os.WriteFile(filepath.Join(dir, f), nil, 0o644)
	}
	got, err := Expand([]string{dir, filepath.Join(dir, "d.cr3")})
	if err != nil {
		t.Fatal(err)
	}
	var rel []string
	for _, g := range got {
		r, _ := filepath.Rel(dir, g)
		rel = append(rel, r)
	}
	want := []string{"a.png", "b.JPG", "d.cr3", "sub/c.heic"}
	if !reflect.DeepEqual(rel, want) {
		t.Fatalf("got %v want %v", rel, want)
	}
	if _, err := Expand([]string{filepath.Join(dir, "missing")}); err == nil {
		t.Fatal("expected error")
	}
}

func TestProcessWithoutModelsRendersAndReportsErrors(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "x.jpg")
	f, _ := os.Create(p)
	jpeg.Encode(f, image.NewRGBA(image.Rect(0, 0, 3000, 2000)), nil)
	f.Close()
	r := &Runner{RenderDir: filepath.Join(dir, "out")}
	res := r.Process(context.Background(), p)
	if res.Error != "" || res.Meta.Width != 3000 || res.TimingsMS["decode"] <= 0 {
		t.Fatalf("%+v", res)
	}
	for _, n := range []string{"x.lg.jpg", "x.sm.jpg"} {
		if _, err := os.Stat(filepath.Join(dir, "out", n)); err != nil {
			t.Fatal(err)
		}
	}
	bad := r.Process(context.Background(), filepath.Join(dir, "nope.jpg"))
	if bad.Error == "" || bad.Faces == nil {
		t.Fatalf("%+v", bad)
	}
}
