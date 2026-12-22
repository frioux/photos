// Package siglip embeds images and text with SigLIP 2 (base, patch16, 224)
// through ONNX Runtime, so text queries can rank images.
package siglip

import (
	"context"
	"fmt"
	"image"
	"slices"
	"strings"
	"sync"
	"time"

	sp "github.com/eliben/go-sentencepiece"
	"github.com/frioux/photos/runner/internal/ep"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/models"
	ort "github.com/yalue/onnxruntime_go"
	"golang.org/x/image/draw"
)

const (
	imageSize = 224
	// textLen is the fixed text length SigLIP 2 was trained with: lowercased
	// text, then <eos>, padded with <pad> (id 0) to 64.
	textLen = 64
	eosID   = 1
)

// visionFile is all that embedding images needs; the other files (1.1 GB of text model and the tokenizer) are for
// queries.
const visionFile = "vision_model.onnx"

// Engine is a loaded SigLIP 2 model pair, or the vision model alone (LoadVision), which embeds no text.
type Engine struct {
	Model    string
	Version  string
	Provider string
	vis, txt *ort.DynamicAdvancedSession
	visMu    sync.Mutex
	txtMu    sync.Mutex
	tok      *sp.Processor
}

// Load opens the set's vision and text models and tokenizer.
func Load(ctx context.Context, store *models.Store, name string) (*Engine, error) {
	return load(ctx, store, name, true)
}

// LoadVision opens the set's vision model only, downloading nothing else: the Engine embeds images and not text.
func LoadVision(ctx context.Context, store *models.Store, name string) (*Engine, error) {
	return load(ctx, store, name, false)
}

func load(ctx context.Context, store *models.Store, name string, text bool) (*Engine, error) {
	set, err := models.Lookup(name)
	if err != nil {
		return nil, err
	}
	if !text {
		set.Files = slices.DeleteFunc(slices.Clone(set.Files), func(f models.File) bool { return f.Name != visionFile })
	}
	// Downloaded on first use; a no-op once present.
	if err := store.Ensure(ctx, set); err != nil {
		return nil, err
	}
	if err := ep.Init(""); err != nil {
		return nil, err
	}
	open := func(file string) (*ort.DynamicAdvancedSession, string, error) {
		p := store.Path(set, file)
		in, out, err := ort.GetInputOutputInfo(p)
		if err != nil {
			return nil, "", err
		}
		if len(in) != 1 || len(out) != 2 {
			return nil, "", fmt.Errorf("%s: want 1 input and 2 outputs", file)
		}
		return ep.NewSession(p, []string{in[0].Name}, []string{out[0].Name, out[1].Name}, ep.Embed)
	}
	e := &Engine{Model: name, Version: set.Version}
	if e.vis, e.Provider, err = open(visionFile); err != nil {
		return nil, err
	}
	if !text {
		return e, nil
	}
	if e.tok, err = sp.NewProcessorFromPath(store.Path(set, "tokenizer.model")); err == nil {
		e.txt, _, err = open("text_model.onnx")
	}
	if err != nil {
		e.vis.Destroy()
		return nil, err
	}
	return e, nil
}

// Close releases the sessions.
func (e *Engine) Close() {
	e.vis.Destroy()
	if e.txt != nil {
		e.txt.Destroy()
	}
}

// Tokenize turns a query into the 64 input ids the text model takes.
func (e *Engine) Tokenize(text string) []int64 { return tokenize(e.tok, text) }

func tokenize(tok *sp.Processor, text string) []int64 {
	ids := make([]int64, textLen)
	n := 0
	for _, t := range tok.Encode(strings.ToLower(text)) {
		if n == textLen-1 { // truncate, leaving room for <eos>
			break
		}
		ids[n] = int64(t.ID)
		n++
	}
	ids[n] = eosID
	return ids
}

// imageTensor squashes the whole image to 224x224 (no crop, as the Hugging
// Face processor does) and normalises each channel to [-1, 1].
func imageTensor(img *image.RGBA) []float32 {
	dst := image.NewRGBA(image.Rect(0, 0, imageSize, imageSize))
	draw.BiLinear.Scale(dst, dst.Bounds(), img, img.Bounds(), draw.Src, nil)
	const plane = imageSize * imageSize
	data := make([]float32, 3*plane)
	for i := 0; i < plane; i++ {
		data[i] = float32(dst.Pix[i*4])/127.5 - 1
		data[plane+i] = float32(dst.Pix[i*4+1])/127.5 - 1
		data[2*plane+i] = float32(dst.Pix[i*4+2])/127.5 - 1
	}
	return data
}

func run(mu *sync.Mutex, s *ort.DynamicAdvancedSession, in ort.Value) ([]float32, error) {
	outs := make([]ort.Value, 2)
	mu.Lock()
	err := s.Run([]ort.Value{in}, outs)
	mu.Unlock()
	if err != nil {
		return nil, err
	}
	defer func() {
		for _, o := range outs {
			if o != nil {
				o.Destroy()
			}
		}
	}()
	return faces.L2(outs[1].(*ort.Tensor[float32]).GetData()), nil // pooler_output
}

// EmbedImage returns the L2-normalised image embedding and how long it took.
func (e *Engine) EmbedImage(img *image.RGBA) ([]float32, time.Duration, error) {
	t0 := time.Now()
	in, err := ort.NewTensor(ort.NewShape(1, 3, imageSize, imageSize), imageTensor(img))
	if err != nil {
		return nil, 0, err
	}
	defer in.Destroy()
	v, err := run(&e.visMu, e.vis, in)
	return v, time.Since(t0), err
}

// EmbedText returns the L2-normalised embedding of a query.
func (e *Engine) EmbedText(q string) ([]float32, error) {
	in, err := ort.NewTensor(ort.NewShape(1, textLen), e.Tokenize(q))
	if err != nil {
		return nil, err
	}
	defer in.Destroy()
	return run(&e.txtMu, e.txt, in)
}
