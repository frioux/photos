// Package faces detects faces (SCRFD), aligns them on the five landmarks and
// embeds them with an ArcFace-family model. Recognition models are swappable
// by name; see specs.
package faces

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/jpeg"
	"math"
	"path/filepath"
	"sync"
	"time"

	"github.com/frioux/photos/runner/internal/ep"
	"github.com/frioux/photos/runner/internal/models"
	ort "github.com/yalue/onnxruntime_go"
	"golang.org/x/image/draw"
)

// spec is how a recognition model wants its input, checked against each
// model's files rather than assumed: all take 112x112 aligned crops from the
// ArcFace template and give 512 floats. They differ in channel order.
type spec struct {
	recFile string
	// bgr is true for models trained on OpenCV-ordered (BGR) input.
	bgr bool
}

// All of these normalise a byte b as (b-127.5)/127.5.
var specs = map[string]spec{
	"buffalo_l":     {recFile: "w600k_r50.onnx"},                // ArcFace R50, WebFace600K, RGB
	"antelopev2":    {recFile: "glintr100.onnx"},                // ArcFace R100, Glint360K, RGB
	"auraface":      {recFile: "glintr100.onnx"},                // R100 retrained on licensed data, RGB
	"adaface_ir101": {recFile: "adaface_ir101.onnx", bgr: true}, // AdaFace IR-101, BGR
}

// Names lists the face model sets that can be loaded.
func Names() []string { return []string{"buffalo_l", "antelopev2", "auraface", "adaface_ir101"} }

// Options are the filters on detections.
type Options struct {
	MinScore float32 // drop detections scoring below this (default 0.6)
	MinSize  int     // drop boxes whose short side is under this many pixels (default 40)
	CropSize int     // side of the face crop JPEG (default 160)
	DetSize  int     // detector input size (default 640)
	// Largest keeps only the largest face. Used by faces-eval, where a photo
	// is labelled with one person.
	Largest bool
}

func (o Options) withDefaults() Options {
	if o.MinScore == 0 {
		o.MinScore = 0.6
	}
	if o.MinSize == 0 {
		o.MinSize = 40
	}
	if o.CropSize == 0 {
		o.CropSize = 160
	}
	return o
}

// Face is one detected, embedded face. Boxes and landmarks are normalised
// 0..1 against the image given to Detect (the oriented image).
type Face struct {
	Box       [4]float32    `json:"box"` // x1, y1, x2, y2
	Score     float32       `json:"score"`
	Landmarks [5][2]float32 `json:"landmarks"`
	Embedding []float32     `json:"embedding"`  // L2-normalised
	Crop      []byte        `json:"-"`          // JPEG
	PixelSize [2]int        `json:"pixel_size"` // box width, height in pixels
}

// Timings of one Detect call.
type Timings struct {
	Detect time.Duration `json:"detect_ns"`
	Embed  time.Duration `json:"embed_ns"`
}

// Engine is a loaded detector and recognition model.
type Engine struct {
	// Model is the set name, Version its pinned version string; both are
	// recorded with every result.
	Model    string
	Version  string
	Provider string // execution provider of the recognition model
	DetProv  string
	spec     spec
	det      *scrfd
	rec      *ort.DynamicAdvancedSession
	recMu    sync.Mutex
	opts     Options
}

// Load opens a face model set, downloading it first if need be.
func Load(ctx context.Context, store *models.Store, name string, opts Options) (*Engine, error) {
	sp, ok := specs[name]
	if !ok {
		return nil, fmt.Errorf("unknown face model %q (known: %v)", name, Names())
	}
	set, err := models.Lookup(name)
	if err != nil {
		return nil, err
	}
	// Downloaded on first use; a no-op once present.
	if err := store.Ensure(ctx, set); err != nil {
		return nil, err
	}
	if err := ep.Init(""); err != nil {
		return nil, err
	}
	opts = opts.withDefaults()
	if opts.DetSize == 0 {
		opts.DetSize = 640
	}
	det, err := newSCRFD(store.Path(set, "det_10g.onnx"), opts.DetSize)
	if err != nil {
		return nil, err
	}
	recPath := filepath.Join(store.Path(set, sp.recFile))
	in, out, err := ort.GetInputOutputInfo(recPath)
	if err != nil {
		det.close()
		return nil, err
	}
	if len(in) != 1 || len(out) != 1 || len(in[0].Dimensions) != 4 || in[0].Dimensions[2] != 112 || in[0].Dimensions[3] != 112 {
		det.close()
		return nil, fmt.Errorf("%s: not a 112x112 single-input recognition model", sp.recFile)
	}
	rec, prov, err := ep.NewSession(recPath, []string{in[0].Name}, []string{out[0].Name}, ep.Face)
	if err != nil {
		det.close()
		return nil, err
	}
	return &Engine{Model: name, Version: set.Version, Provider: prov, DetProv: det.Provider, spec: sp, det: det, rec: rec, opts: opts}, nil
}

// Close releases the sessions.
func (e *Engine) Close() {
	e.det.close()
	e.rec.Destroy()
}

// Detect finds, filters, aligns and embeds the faces of an oriented image.
func (e *Engine) Detect(img *image.RGBA) ([]Face, Timings, error) {
	var tm Timings
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	t0 := time.Now()
	dets, err := e.det.detect(img, e.opts.MinScore)
	tm.Detect = time.Since(t0)
	if err != nil {
		return nil, tm, err
	}
	kept := dets[:0]
	for _, d := range dets {
		if d.score < e.opts.MinScore || int(min(d.box[2]-d.box[0], d.box[3]-d.box[1])) < e.opts.MinSize {
			continue
		}
		kept = append(kept, d)
	}
	if e.opts.Largest && len(kept) > 1 {
		best := 0
		area := func(d detection) float32 { return (d.box[2] - d.box[0]) * (d.box[3] - d.box[1]) }
		for i := range kept {
			if area(kept[i]) > area(kept[best]) {
				best = i
			}
		}
		kept = kept[best : best+1]
	}
	t0 = time.Now()
	faces := make([]Face, 0, len(kept))
	for _, d := range kept {
		emb, err := e.embed(img, d.lm)
		if err != nil {
			return nil, tm, err
		}
		crop, err := cropJPEG(img, d.box, e.opts.CropSize)
		if err != nil {
			return nil, tm, err
		}
		f := Face{Score: d.score, Embedding: emb, Crop: crop,
			PixelSize: [2]int{int(d.box[2] - d.box[0]), int(d.box[3] - d.box[1])}}
		fw, fh := float32(w), float32(h)
		clamp := func(v float32) float32 { return min(max(v, 0), 1) }
		f.Box = [4]float32{clamp(d.box[0] / fw), clamp(d.box[1] / fh), clamp(d.box[2] / fw), clamp(d.box[3] / fh)}
		for k := range d.lm {
			f.Landmarks[k] = [2]float32{d.lm[k][0] / fw, d.lm[k][1] / fh}
		}
		faces = append(faces, f)
	}
	tm.Embed = time.Since(t0)
	return faces, tm, nil
}

func (e *Engine) embed(img *image.RGBA, lm [5][2]float32) ([]float32, error) {
	in, err := ort.NewTensor(ort.NewShape(1, 3, 112, 112), alignedInput(img, lm, e.spec.bgr))
	if err != nil {
		return nil, err
	}
	defer in.Destroy()
	outs := make([]ort.Value, 1)
	e.recMu.Lock()
	err = e.rec.Run([]ort.Value{in}, outs)
	e.recMu.Unlock()
	if err != nil {
		return nil, err
	}
	defer outs[0].Destroy()
	return L2(outs[0].(*ort.Tensor[float32]).GetData()), nil
}

// L2 returns a unit-length copy of v.
func L2(v []float32) []float32 {
	var s float64
	for _, x := range v {
		s += float64(x) * float64(x)
	}
	o := make([]float32, len(v))
	if s == 0 {
		return o
	}
	n := float32(math.Sqrt(s))
	for i := range v {
		o[i] = v[i] / n
	}
	return o
}

// The ArcFace 112x112 landmark template.
var arcDst = [5][2]float64{{38.2946, 51.6963}, {73.5318, 51.5014}, {56.0252, 71.7366}, {41.5493, 92.3655}, {70.7299, 92.2041}}

// similarity fits the scale+rotation+translation that maps src onto the
// template by least squares: x' = a*x - b*y + tx, y' = b*x + a*y + ty.
func similarity(src [5][2]float32) (a, b, tx, ty float64) {
	var sx, sy, dx, dy float64
	for i := 0; i < 5; i++ {
		sx += float64(src[i][0])
		sy += float64(src[i][1])
		dx += arcDst[i][0]
		dy += arcDst[i][1]
	}
	sx, sy, dx, dy = sx/5, sy/5, dx/5, dy/5
	var num1, num2, den float64
	for i := 0; i < 5; i++ {
		px, py := float64(src[i][0])-sx, float64(src[i][1])-sy
		qx, qy := arcDst[i][0]-dx, arcDst[i][1]-dy
		num1 += px*qx + py*qy
		num2 += px*qy - py*qx
		den += px*px + py*py
	}
	if den < 1e-9 { // all five keypoints on one pixel: no scale or rotation to find
		a, b = 1, 0
	} else {
		a, b = num1/den, num2/den
	}
	tx = dx - (a*sx - b*sy)
	ty = dy - (b*sx + a*sy)
	return
}

// alignedInput warps the face to the 112x112 template and returns an NCHW
// tensor body normalised to [-1, 1].
func alignedInput(img *image.RGBA, lm [5][2]float32, bgr bool) []float32 {
	a, b, tx, ty := similarity(lm)
	det := a*a + b*b
	const n = 112
	data := make([]float32, 3*n*n)
	ri, bi := 0, 2
	if bgr {
		ri, bi = 2, 0
	}
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			px, py := float64(x)-tx, float64(y)-ty
			c := sampleBilinear(img, (a*px+b*py)/det, (-b*px+a*py)/det)
			i := y*n + x
			data[ri*n*n+i] = (float32(c[0]) - 127.5) / 127.5
			data[n*n+i] = (float32(c[1]) - 127.5) / 127.5
			data[bi*n*n+i] = (float32(c[2]) - 127.5) / 127.5
		}
	}
	return data
}

func sampleBilinear(img *image.RGBA, x, y float64) [3]float64 {
	bnd := img.Bounds()
	x0, y0 := int(math.Floor(x)), int(math.Floor(y))
	fx, fy := x-float64(x0), y-float64(y0)
	var out [3]float64
	for dy := 0; dy < 2; dy++ {
		for dx := 0; dx < 2; dx++ {
			xx, yy := min(max(x0+dx, 0), bnd.Dx()-1), min(max(y0+dy, 0), bnd.Dy()-1)
			wgt := (1 - math.Abs(float64(dx)-fx)) * (1 - math.Abs(float64(dy)-fy))
			o := yy*img.Stride + xx*4
			out[0] += wgt * float64(img.Pix[o])
			out[1] += wgt * float64(img.Pix[o+1])
			out[2] += wgt * float64(img.Pix[o+2])
		}
	}
	return out
}

// cropJPEG cuts a square around the box with a margin and scales it to size.
func cropJPEG(img *image.RGBA, box [4]float32, size int) ([]byte, error) {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	cx, cy := float64(box[0]+box[2])/2, float64(box[1]+box[3])/2
	side := math.Max(float64(box[2]-box[0]), float64(box[3]-box[1])) * 1.5
	side = math.Min(side, float64(min(w, h)))
	x0 := math.Min(math.Max(cx-side/2, 0), float64(w)-side)
	y0 := math.Min(math.Max(cy-side/2, 0), float64(h)-side)
	src := image.Rect(int(x0), int(y0), int(x0+side), int(y0+side))
	dst := image.NewRGBA(image.Rect(0, 0, size, size))
	draw.CatmullRom.Scale(dst, dst.Bounds(), img, src, draw.Src, nil)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 85}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
