package runloop

import (
	"image"
	"reflect"
	"testing"

	"github.com/frioux/photos/runner/internal/mirror"
)

// fakeEmbedder remembers the size of each picture it was given.
type fakeEmbedder struct {
	sizes    []image.Point
	unloaded int
}

func (e *fakeEmbedder) Model() string { return "siglip2_base@test" }

func (e *fakeEmbedder) Embed(img *image.RGBA) ([]float32, error) {
	e.sizes = append(e.sizes, img.Bounds().Size())
	v := make([]float32, 768)
	v[3] = 1
	return v, nil
}

func (e *fakeEmbedder) Unload() { e.unloaded++ }

// addEmbedPhoto is a photo whose two thumbnails exist, of the given sizes.
func (f *fakeWorker) addEmbedPhoto(id int64, sm, lg image.Point) *fPhoto {
	p := f.addFacesPhoto(id)
	f.mu.Lock()
	defer f.mu.Unlock()
	p.lg = testJPEG(lg.X, lg.Y)
	f.thumbs[p.dropbox+"/sm"] = testJPEG(sm.X, sm.Y)
	return p
}

func TestEmbedSendsTheEmbeddingOfTheSmallThumbnail(t *testing.T) {
	fw := newFake(t)
	fw.addEmbedPhoto(1, image.Pt(320, 240), image.Pt(800, 600))
	e := &fakeEmbedder{}
	g := newRig(t, fw, nil, Config{Kinds: []string{"embed"}, Embedder: e, StopAfter: 1, Workers: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["embed"] != "done" || p.meta["model"] != "siglip2_base@test" {
		t.Fatalf("%v %v", p.state, p.meta)
	}
	want := make([]float32, 768)
	want[3] = 1
	if p.meta["embedding"] != mirror.EncodeVec(want) {
		t.Error("the embedding sent is not the model's")
	}
	if !reflect.DeepEqual(fw.gets, []string{p.dropbox + "/sm"}) || !reflect.DeepEqual(e.sizes, []image.Point{{320, 240}}) {
		t.Errorf("fetched %v, embedded %v", fw.gets, e.sizes)
	}
}

func TestEmbedTakesTheLargeThumbnailOfALongPicture(t *testing.T) {
	fw := newFake(t)
	fw.addEmbedPhoto(1, image.Pt(640, 100), image.Pt(2048, 320))
	e := &fakeEmbedder{}
	g := newRig(t, fw, nil, Config{Kinds: []string{"embed"}, Embedder: e, StopAfter: 1})
	if err := g.run(); err != nil {
		t.Fatal(err)
	}
	p := fw.photo(1)
	if p.state["embed"] != "done" || !reflect.DeepEqual(fw.gets, []string{p.dropbox + "/sm", p.dropbox + "/lg"}) || !reflect.DeepEqual(e.sizes, []image.Point{{2048, 320}}) {
		t.Errorf("%v: fetched %v, embedded %v", p.state, fw.gets, e.sizes)
	}
}

func TestEmbedNeedsAModel(t *testing.T) {
	if _, err := New(Config{Kinds: []string{"embed"}, DataDir: t.TempDir()}, nil, nil); err == nil {
		t.Error("made with no model")
	}
}
