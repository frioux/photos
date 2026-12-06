package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/frioux/photos/runner/internal/caption"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/models"
	"github.com/frioux/photos/runner/internal/pipeline"
	"github.com/frioux/photos/runner/internal/siglip"
)

// captionFlags are the flags that configure captions.
type captionFlags struct {
	model, mmproj, server string
	idle                  time.Duration
}

func (c *captionFlags) register(fs *flag.FlagSet) {
	fs.StringVar(&c.model, "caption-model", "gemma4_12b", "caption model: a model set name, or the path of a .gguf file")
	fs.StringVar(&c.mmproj, "caption-mmproj", "", "multimodal projector .gguf (needed with a .gguf path)")
	fs.StringVar(&c.server, "llama-server", "", "path to llama-server (default: on PATH)")
	fs.DurationVar(&c.idle, "caption-idle", 10*time.Minute, "stop llama-server after this long unused")
}

// open resolves the model, downloading a named set, and returns a captioner
// whose server starts on first use.
func (c *captionFlags) open(ctx context.Context, st *models.Store) (*caption.Captioner, pipeline.Stage, error) {
	var gguf, proj, name, version string
	if strings.HasSuffix(c.model, ".gguf") {
		gguf, proj, name, version = c.model, c.mmproj, filepath.Base(c.model), "local file"
	} else {
		set, err := models.Lookup(c.model)
		if err != nil {
			return nil, pipeline.Stage{}, err
		}
		if set.Kind != "caption" {
			return nil, pipeline.Stage{}, fmt.Errorf("%s is not a caption model", c.model)
		}
		if err := st.Ensure(ctx, set); err != nil {
			return nil, pipeline.Stage{}, err
		}
		gguf, proj = st.Path(set, set.Files[0].Name), st.Path(set, set.Files[1].Name)
		name, version = set.Name, set.Version
	}
	srv := &caption.Server{Exe: c.server, Model: gguf, MMProj: proj, Idle: c.idle,
		Log: func(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) }}
	return &caption.Captioner{S: srv, Model: name}, pipeline.Stage{Model: name, Version: version, Provider: "llama.cpp"}, nil
}

func cmdIndex(ctx context.Context, args []string) error {
	var c common
	var cf captionFlags
	fs := newFlags("index", &c)
	faceModel := fs.String("faces", "buffalo_l", "face model set ("+strings.Join(faces.Names(), ", ")+"); empty to skip faces")
	noEmbed := fs.Bool("no-embed", false, "skip the SigLIP image embedding")
	doCaption := fs.Bool("caption", false, "also caption each image (starts llama-server)")
	withVecs := fs.Bool("embeddings", false, "include embedding vectors in the output")
	crops := fs.String("crops", "", "directory to write face crop JPEGs to")
	renders := fs.String("render", "", "directory to write lg and sm renders to")
	minScore := fs.Float64("min-score", 0.6, "drop faces with det_score below this")
	minSize := fs.Int("min-size", 40, "drop faces whose short side is under this many pixels")
	detSize := fs.Int("det-size", 640, "face detector input size")
	out := fs.String("out", "", "write JSON here instead of stdout")
	cf.register(fs)
	pos, err := parse(fs, args)
	if err != nil {
		return err
	}
	if len(pos) == 0 {
		return fmt.Errorf("usage: runner index <files or dirs> [flags]")
	}
	files, err := pipeline.Expand(pos)
	if err != nil {
		return err
	}
	st := c.store()
	if err := c.initORT(); err != nil {
		return err
	}
	r := &pipeline.Runner{IncludeEmbeddings: *withVecs, CropDir: *crops, RenderDir: *renders}
	if *faceModel != "" {
		if r.Faces, err = faces.Load(ctx, st, *faceModel, faces.Options{MinScore: float32(*minScore), MinSize: *minSize, DetSize: *detSize}); err != nil {
			return err
		}
		defer r.Faces.Close()
	}
	if !*noEmbed {
		if r.Siglip, err = siglip.Load(ctx, st, "siglip2_base"); err != nil {
			return err
		}
		defer r.Siglip.Close()
	}
	if *doCaption {
		if r.Caption, r.CapStage, err = cf.open(ctx, st); err != nil {
			return err
		}
		defer r.Caption.S.Close()
	}
	results := make([]*pipeline.Result, 0, len(files))
	for _, f := range files {
		if ctx.Err() != nil {
			break
		}
		results = append(results, r.Process(ctx, f))
	}
	w := os.Stdout
	if *out != "" {
		if w, err = os.Create(*out); err != nil {
			return err
		}
		defer w.Close()
	}
	return writeJSON(w, map[string]any{"results": results})
}
