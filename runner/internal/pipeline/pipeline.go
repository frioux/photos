// Package pipeline runs the per-file stages: decode, render, faces, image
// embedding and caption, with timings.
package pipeline

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/frioux/photos/runner/internal/caption"
	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/render"
	"github.com/frioux/photos/runner/internal/siglip"
)

// Extensions of files the runner can decode (no camera RAW).
var imageExt = map[string]bool{".jpg": true, ".jpeg": true, ".png": true, ".gif": true, ".webp": true, ".bmp": true, ".tif": true, ".tiff": true, ".heic": true, ".heif": true}

// IsImage reports whether a path has an extension the runner decodes.
func IsImage(path string) bool { return imageExt[strings.ToLower(filepath.Ext(path))] }

// Expand turns files and directories into a sorted list of image files.
// Directories are walked recursively; explicitly named files are kept
// whatever their extension.
func Expand(args []string) ([]string, error) {
	var out []string
	for _, a := range args {
		st, err := os.Stat(a)
		if err != nil {
			return nil, err
		}
		if !st.IsDir() {
			out = append(out, a)
			continue
		}
		err = filepath.WalkDir(a, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !d.IsDir() && !strings.HasPrefix(d.Name(), ".") && IsImage(p) {
				out = append(out, p)
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	sort.Strings(out)
	return out, nil
}

// Stage names a model that produced a result, recorded with it.
type Stage struct {
	Model    string `json:"model"`
	Version  string `json:"version"`
	Provider string `json:"provider,omitempty"`
}

// FaceOut is a face in a Result. Embedding is present only when asked for.
type FaceOut struct {
	Box       [4]float32    `json:"box"`
	Score     float32       `json:"score"`
	Landmarks [5][2]float32 `json:"landmarks"`
	PixelSize [2]int        `json:"pixel_size"`
	Embedding []float32     `json:"embedding,omitempty"`
	CropFile  string        `json:"crop_file,omitempty"`
}

// Result is everything learned about one file.
type Result struct {
	Path      string          `json:"path"`
	Error     string          `json:"error,omitempty"`
	Meta      *decode.Meta    `json:"meta,omitempty"`
	FaceModel *Stage          `json:"face_model,omitempty"`
	Faces     []FaceOut       `json:"faces"`
	ImgModel  *Stage          `json:"image_embedding_model,omitempty"`
	ImgEmb    []float32       `json:"image_embedding,omitempty"`
	CapModel  *Stage          `json:"caption_model,omitempty"`
	Caption   *caption.Result `json:"caption,omitempty"`
	// TimingsMS are milliseconds per stage.
	TimingsMS map[string]float64 `json:"timings_ms"`
}

// Runner holds the loaded stages; nil stages are skipped.
type Runner struct {
	Faces    *faces.Engine
	Siglip   *siglip.Engine
	Caption  *caption.Captioner
	CapStage Stage
	// IncludeEmbeddings puts vectors in results.
	IncludeEmbeddings bool
	// CropDir, when set, receives each face crop as a JPEG.
	CropDir string
	// RenderDir, when set, receives the lg and sm renders.
	RenderDir string
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// Process runs the stages on one file. A failure is recorded in the Result,
// not returned, so a batch carries on.
func (r *Runner) Process(ctx context.Context, path string) *Result {
	res := &Result{Path: path, Faces: []FaceOut{}, TimingsMS: map[string]float64{}}
	if err := r.process(ctx, path, res); err != nil {
		res.Error = err.Error()
	}
	return res
}

func (r *Runner) process(ctx context.Context, path string, res *Result) error {
	t0 := time.Now()
	img, err := decode.Open(path)
	if err != nil {
		return err
	}
	res.TimingsMS["decode"] = ms(time.Since(t0))
	res.Meta = &img.Meta

	// Everything downstream works from the lg render, as the Worker's design
	// loads the lg thumbnail.
	t0 = time.Now()
	lg := render.Resize(img.RGBA, render.Lg.LongEdge)
	res.TimingsMS["resize_lg"] = ms(time.Since(t0))

	base := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if r.RenderDir != "" {
		if err := os.MkdirAll(r.RenderDir, 0o755); err != nil {
			return err
		}
		for _, s := range []render.Size{render.Lg, render.Sm} {
			t0 = time.Now()
			data, _, _, err := render.JPEG(img.RGBA, s)
			if err != nil {
				return err
			}
			res.TimingsMS["render_"+s.Name] = ms(time.Since(t0))
			if err := os.WriteFile(filepath.Join(r.RenderDir, base+"."+s.Name+".jpg"), data, 0o644); err != nil {
				return err
			}
		}
	}

	if r.Faces != nil {
		fcs, tm, err := r.Faces.Detect(lg)
		if err != nil {
			return fmt.Errorf("faces: %w", err)
		}
		res.FaceModel = &Stage{r.Faces.Model, r.Faces.Version, r.Faces.Provider}
		res.TimingsMS["face_detect"], res.TimingsMS["face_embed"] = ms(tm.Detect), ms(tm.Embed)
		for i, f := range fcs {
			o := FaceOut{Box: f.Box, Score: f.Score, Landmarks: f.Landmarks, PixelSize: f.PixelSize}
			if r.IncludeEmbeddings {
				o.Embedding = f.Embedding
			}
			if r.CropDir != "" {
				if err := os.MkdirAll(r.CropDir, 0o755); err != nil {
					return err
				}
				o.CropFile = filepath.Join(r.CropDir, fmt.Sprintf("%s.face%d.jpg", base, i))
				if err := os.WriteFile(o.CropFile, f.Crop, 0o644); err != nil {
					return err
				}
			}
			res.Faces = append(res.Faces, o)
		}
	}
	if r.Siglip != nil {
		v, d, err := r.Siglip.EmbedImage(lg)
		if err != nil {
			return fmt.Errorf("image embedding: %w", err)
		}
		res.ImgModel = &Stage{r.Siglip.Model, r.Siglip.Version, r.Siglip.Provider}
		res.TimingsMS["image_embed"] = ms(d)
		if r.IncludeEmbeddings {
			res.ImgEmb = v
		}
	}
	if r.Caption != nil {
		data, _, _, err := render.JPEG(img.RGBA, render.Sm)
		if err != nil {
			return err
		}
		c, d, err := r.Caption.Caption(ctx, data)
		res.TimingsMS["caption"] = ms(d)
		if err != nil {
			return fmt.Errorf("caption: %w", err)
		}
		st := r.CapStage
		res.CapModel, res.Caption = &st, &c
	}
	return nil
}
