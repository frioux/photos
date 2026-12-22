package siglip

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	sp "github.com/eliben/go-sentencepiece"
	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/models"
)

// modelDir finds the downloaded tokenizer, or skips the test.
func tokenizerOrSkip(t *testing.T) *sp.Processor {
	t.Helper()
	dir := os.Getenv("PHOTOS_RUNNER_DATA")
	if dir == "" {
		cache, _ := os.UserCacheDir()
		dir = filepath.Join(cache, "photos-runner")
	}
	p := filepath.Join(dir, "models", "siglip2_base", "tokenizer.model")
	tok, err := sp.NewProcessorFromPath(p)
	if err != nil {
		t.Skipf("SigLIP tokenizer not present (%v); fetch with: go run . models download siglip2_base", err)
	}
	return tok
}

// The reference ids come from the model's published tokenizer.json (Hugging
// Face tokenizers) cross-checked against tokenizer.model (sentencepiece); see
// testdata/make_tokenizer_reference.py.
func TestTokenizerParity(t *testing.T) {
	tok := tokenizerOrSkip(t)
	raw, err := os.ReadFile("testdata/tokenizer_reference.json")
	if err != nil {
		t.Fatal(err)
	}
	var refs []struct {
		Text string
		IDs  []int64
	}
	if err := json.Unmarshal(raw, &refs); err != nil {
		t.Fatal(err)
	}
	for _, r := range refs {
		got := tokenize(tok, r.Text)
		want := make([]int64, textLen)
		if len(r.IDs) <= textLen {
			copy(want, r.IDs)
		} else { // truncated: first 63 tokens, then <eos>
			copy(want, r.IDs[:textLen-1])
			want[textLen-1] = eosID
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("%q: id %d: got %v want %v", r.Text, i, got[:12], want[:12])
				break
			}
		}
	}
	if len(refs) < 10 {
		t.Fatal("too few reference strings")
	}
}

func TestImageTensorLayout(t *testing.T) {
	// A solid red image: channel 0 is +1, others -1.
	img := imageForTest(255, 0, 0)
	d := imageTensor(img)
	const plane = imageSize * imageSize
	if d[0] != 1 || d[plane] != -1 || d[2*plane] != -1 || len(d) != 3*plane {
		t.Fatalf("%v %v %v", d[0], d[plane], d[2*plane])
	}
}

func TestTextRanksImages(t *testing.T) {
	st := &models.Store{Dir: models.DefaultDir()}
	set, _ := models.Lookup("siglip2_base")
	if !st.Present(set) {
		t.Skipf("siglip2_base not present in %s; fetch with: go run . models download siglip2_base", st.Dir)
	}
	e, err := Load(context.Background(), st, "siglip2_base")
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	names := []string{"cat", "beach", "snow"}
	var vecs [][]float32
	for _, n := range names {
		img, err := decode.Open(filepath.Join("..", "..", "testdata", "scenes", n+".jpg"))
		if err != nil {
			t.Fatal(err)
		}
		v, _, err := e.EmbedImage(img.RGBA)
		if err != nil {
			t.Fatal(err)
		}
		if len(v) != 768 {
			t.Fatalf("image embedding has %d dims", len(v))
		}
		vecs = append(vecs, v)
	}
	for q, want := range map[string]string{
		"a photo of a cat":                     "cat",
		"Waves crashing on a beach by the sea": "beach",
		"snow covered mountains in winter":     "snow",
	} {
		tv, err := e.EmbedText(q)
		if err != nil {
			t.Fatal(err)
		}
		nn := cluster.Nearest(tv, vecs, 3, nil)
		if names[nn[0].Index] != want {
			t.Errorf("%q ranked %s first, want %s (%v)", q, names[nn[0].Index], want, nn)
		}
	}
}

// The runner's embed work loads the vision model alone, and must get the vectors the pair gives.
func TestVisionOnlyEmbedsAsThePairDoes(t *testing.T) {
	st := &models.Store{Dir: models.DefaultDir()}
	set, _ := models.Lookup("siglip2_base")
	if !st.Present(set) {
		t.Skipf("siglip2_base not present in %s; fetch with: go run . models download siglip2_base", st.Dir)
	}
	img, err := decode.Open(filepath.Join("..", "..", "testdata", "scenes", "cat.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	var got [2][]float32
	for i, load := range []func(context.Context, *models.Store, string) (*Engine, error){LoadVision, Load} {
		e, err := load(context.Background(), st, "siglip2_base")
		if err != nil {
			t.Fatal(err)
		}
		defer e.Close()
		for range 3 {
			v, took, err := e.EmbedImage(img.RGBA)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("%s: %v", e.Provider, took)
			got[i] = v
		}
	}
	if len(got[0]) != 768 || cluster.Dot(got[0], got[1]) < 0.9999 {
		t.Errorf("%d dims, cosine %v", len(got[0]), cluster.Dot(got[0], got[1]))
	}
}
