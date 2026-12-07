package faces

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"math"
	"path/filepath"
	"sort"
	"testing"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/models"
)

func TestSimilarityOfTemplateIsIdentity(t *testing.T) {
	var lm [5][2]float32
	for i, p := range arcDst {
		lm[i] = [2]float32{float32(p[0]), float32(p[1])}
	}
	a, b, tx, ty := similarity(lm)
	if math.Abs(a-1) > 1e-6 || math.Abs(b) > 1e-6 || math.Abs(tx) > 1e-4 || math.Abs(ty) > 1e-4 {
		t.Fatalf("%v %v %v %v", a, b, tx, ty)
	}
	// Landmarks twice as large, shifted: scale 0.5.
	for i := range lm {
		lm[i] = [2]float32{lm[i][0]*2 + 10, lm[i][1]*2 + 20}
	}
	a, b, _, _ = similarity(lm)
	if math.Abs(a-0.5) > 1e-6 || math.Abs(b) > 1e-6 {
		t.Fatalf("%v %v", a, b)
	}
}

func TestAlignedInputChannelOrder(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 200, 200))
	for i := 0; i < len(img.Pix); i += 4 {
		img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = 255, 0, 0, 255 // red
	}
	var lm [5][2]float32
	for i, p := range arcDst {
		lm[i] = [2]float32{float32(p[0]), float32(p[1])}
	}
	rgb, bgr := alignedInput(img, lm, false), alignedInput(img, lm, true)
	const n = 112 * 112
	if rgb[0] != 1 || rgb[n] != -1 || rgb[2*n] != -1 {
		t.Fatalf("rgb: %v %v %v", rgb[0], rgb[n], rgb[2*n])
	}
	if bgr[0] != -1 || bgr[n] != -1 || bgr[2*n] != 1 {
		t.Fatalf("bgr: %v %v %v", bgr[0], bgr[n], bgr[2*n])
	}
}

func TestNMS(t *testing.T) {
	d := []detection{
		{box: [4]float32{0, 0, 100, 100}, score: 0.7},
		{box: [4]float32{5, 5, 105, 105}, score: 0.9},
		{box: [4]float32{300, 300, 400, 400}, score: 0.6},
	}
	got := nms(d, 0.4)
	if len(got) != 2 || got[0].score != 0.9 || got[1].score != 0.6 {
		t.Fatalf("%+v", got)
	}
}

func TestL2AndCrop(t *testing.T) {
	v := L2([]float32{3, 4})
	if v[0] != 0.6 || v[1] != 0.8 {
		t.Fatal(v)
	}
	if z := L2([]float32{0, 0}); z[0] != 0 {
		t.Fatal(z)
	}
	img := image.NewRGBA(image.Rect(0, 0, 300, 200))
	for i := range img.Pix {
		img.Pix[i] = 200
	}
	// A box hanging off the corner still gives a full-size crop.
	data, err := cropJPEG(img, [4]float32{250, 150, 340, 240}, 160)
	if err != nil {
		t.Fatal(err)
	}
	got, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil || got.Bounds().Dx() != 160 || got.Bounds().Dy() != 160 {
		t.Fatalf("%v %v", err, got.Bounds())
	}
}

func testStore(t *testing.T, name string) *models.Store {
	t.Helper()
	st := &models.Store{Dir: models.DefaultDir()}
	set, err := models.Lookup(name)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Present(set) {
		t.Skipf("model set %s not present in %s; fetch with: go run . models download %s", name, st.Dir, name)
	}
	return st
}

// miniSet reads testdata/faces/<person>/*.jpg.
func miniSet(t *testing.T) (labels, paths []string) {
	t.Helper()
	dirs, _ := filepath.Glob(filepath.Join("..", "..", "testdata", "faces", "*"))
	for _, d := range dirs {
		files, _ := filepath.Glob(filepath.Join(d, "*.jpg"))
		for _, f := range files {
			labels, paths = append(labels, filepath.Base(d)), append(paths, f)
		}
	}
	if len(paths) < 8 {
		t.Fatalf("mini-set missing: %d photos", len(paths))
	}
	return
}

func TestMiniSetSameBeatsDifferent(t *testing.T) {
	labels, paths := miniSet(t)
	for _, name := range Names() {
		t.Run(name, func(t *testing.T) {
			e, err := Load(context.Background(), testStore(t, name), name, Options{Largest: true})
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			if e.Version == "" || e.Model != name {
				t.Fatalf("version not recorded: %+v", e)
			}
			var vecs [][]float32
			var who []string
			for i, p := range paths {
				img, err := decode.Open(p)
				if err != nil {
					t.Fatal(err)
				}
				fcs, _, err := e.Detect(img.RGBA)
				if err != nil {
					t.Fatal(err)
				}
				if len(fcs) != 1 {
					t.Fatalf("%s: %d faces, want 1", p, len(fcs))
				}
				f := fcs[0]
				if len(f.Embedding) != 512 || math.Abs(float64(cluster.Dot(f.Embedding, f.Embedding))-1) > 1e-4 {
					t.Fatalf("%s: embedding not 512-d unit length", p)
				}
				for _, v := range f.Box {
					if v < 0 || v > 1 {
						t.Fatalf("%s: box not normalised: %v", p, f.Box)
					}
				}
				if f.Box[0] >= f.Box[2] || f.Box[1] >= f.Box[3] || f.Score < 0.6 {
					t.Fatalf("%s: %+v", p, f)
				}
				if c, err := jpeg.Decode(bytes.NewReader(f.Crop)); err != nil || c.Bounds().Dx() != 160 {
					t.Fatalf("%s: bad crop", p)
				}
				vecs, who = append(vecs, f.Embedding), append(who, labels[i])
			}
			var same, diff []float64
			for i := range vecs {
				for j := i + 1; j < len(vecs); j++ {
					s := float64(cluster.Dot(vecs[i], vecs[j]))
					if who[i] == who[j] {
						same = append(same, s)
					} else {
						diff = append(diff, s)
					}
				}
			}
			mean := func(v []float64) float64 {
				var s float64
				for _, x := range v {
					s += x
				}
				return s / float64(len(v))
			}
			sort.Float64s(same)
			sort.Float64s(diff)
			t.Logf("%s: same mean %.3f (min %.3f), diff mean %.3f (max %.3f)", name, mean(same), same[0], mean(diff), diff[len(diff)-1])
			if mean(same) < mean(diff)+0.4 {
				t.Errorf("same-person similarity %.3f not clearly above different-person %.3f", mean(same), mean(diff))
			}
			// Nearest neighbour of every face is the same person.
			for i := range vecs {
				nn := cluster.Nearest(vecs[i], vecs, 1, func(j int) bool { return j == i })
				if who[nn[0].Index] != who[i] {
					t.Errorf("%s: nearest neighbour of %s is %s", name, paths[i], who[nn[0].Index])
				}
			}
		})
	}
}

func TestFiltersAndCrops(t *testing.T) {
	_, paths := miniSet(t)
	st := testStore(t, "buffalo_l")
	img, err := decode.Open(paths[0])
	if err != nil {
		t.Fatal(err)
	}
	for name, o := range map[string]Options{"size": {MinSize: 100000}, "score": {MinScore: 0.9999}} {
		e, err := Load(context.Background(), st, "buffalo_l", o)
		if err != nil {
			t.Fatal(err)
		}
		fcs, _, err := e.Detect(img.RGBA)
		e.Close()
		if err != nil || len(fcs) != 0 {
			t.Errorf("%s filter: %d faces, %v", name, len(fcs), err)
		}
	}
	// Faces in an all-white image: none, and no error.
	e, _ := Load(context.Background(), st, "buffalo_l", Options{})
	defer e.Close()
	white := image.NewRGBA(image.Rect(0, 0, 400, 300))
	for i := range white.Pix {
		white.Pix[i] = 255
	}
	if fcs, _, err := e.Detect(white); err != nil || len(fcs) != 0 {
		t.Fatalf("%d %v", len(fcs), err)
	}
}

func TestSimilarityOfIdenticalKeypointsIsFinite(t *testing.T) {
	var lm [5][2]float32
	for i := range lm {
		lm[i] = [2]float32{40, 60}
	}
	a, b, tx, ty := similarity(lm)
	for _, v := range []float64{a, b, tx, ty} {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			t.Fatalf("%v %v %v %v", a, b, tx, ty)
		}
	}
}
