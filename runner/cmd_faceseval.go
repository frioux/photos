package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/faceeval"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/pipeline"
	"github.com/frioux/photos/runner/internal/render"
)

// evalOutput is the JSON written by faces-eval.
type evalOutput struct {
	Dir     string      `json:"dir"`
	Images  int         `json:"images"`
	Skipped []skipped   `json:"skipped,omitempty"`
	Models  []modelEval `json:"models"`
}

type skipped struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type modelEval struct {
	faceeval.Report
	Provider      string  `json:"provider"`
	NoFace        int     `json:"images_without_face"`
	DetectMSImage float64 `json:"detect_ms_per_image"`
	EmbedMSFace   float64 `json:"embed_ms_per_face"`
}

func cmdFacesEval(ctx context.Context, args []string) error {
	var c common
	fs := newFlags("faces-eval", &c)
	list := fs.String("models", "buffalo_l", "comma-separated face model sets to compare")
	minScore := fs.Float64("min-score", 0.6, "drop faces with det_score below this")
	minSize := fs.Int("min-size", 40, "drop faces whose short side is under this many pixels")
	detSize := fs.Int("det-size", 640, "face detector input size")
	allFaces := fs.Bool("all-faces", false, "use every face in a photo, not just the largest")
	minCluster := fs.Int("min-cluster", 5, "smallest cluster")
	maxDist := fs.Float64("max-dist", 0.6, "clustering link: largest cosine distance")
	knn := fs.Int("knn", 10, "clustering link: neighbours considered")
	jsonOut := fs.String("json", "", "write JSON here ('-' for stdout, which then replaces the table)")
	pos, err := parse(fs, args)
	if err != nil {
		return err
	}
	if len(pos) != 1 {
		return fmt.Errorf("usage: runner faces-eval <dir> [-models a,b]")
	}
	people, err := os.ReadDir(pos[0])
	if err != nil {
		return err
	}
	type photo struct{ label, path string }
	var photos []photo
	for _, p := range people {
		if !p.IsDir() || strings.HasPrefix(p.Name(), ".") {
			continue
		}
		fl, err := pipeline.Expand([]string{filepath.Join(pos[0], p.Name())})
		if err != nil {
			return err
		}
		for _, f := range fl {
			photos = append(photos, photo{p.Name(), f})
		}
	}
	if len(photos) == 0 {
		return fmt.Errorf("%s: no person subfolders with images", pos[0])
	}
	if err := c.initORT(); err != nil {
		return err
	}
	st := c.store()
	names := splitList(*list)
	engines := make([]*faces.Engine, len(names))
	for i, n := range names {
		engines[i], err = faces.Load(ctx, st, n, faces.Options{MinScore: float32(*minScore), MinSize: *minSize, DetSize: *detSize, Largest: !*allFaces})
		if err != nil {
			return err
		}
		defer engines[i].Close()
	}
	items := make([][]faceeval.Item, len(names))
	out := evalOutput{Dir: pos[0]}
	evs := make([]modelEval, len(names))
	var detT, embT = make([]time.Duration, len(names)), make([]time.Duration, len(names))
	nFaces := make([]int, len(names))
	for _, ph := range photos {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		img, err := decode.Open(ph.path)
		if err != nil {
			out.Skipped = append(out.Skipped, skipped{ph.path, err.Error()})
			continue
		}
		out.Images++
		lg := render.Resize(img.RGBA, render.Lg.LongEdge)
		for i, e := range engines {
			fcs, tm, err := e.Detect(lg)
			if err != nil {
				return fmt.Errorf("%s on %s: %w", names[i], ph.path, err)
			}
			detT[i] += tm.Detect
			embT[i] += tm.Embed
			nFaces[i] += len(fcs)
			if len(fcs) == 0 {
				evs[i].NoFace++
			}
			for _, f := range fcs {
				items[i] = append(items[i], faceeval.Item{Label: ph.label, Source: ph.path, Vec: f.Embedding})
			}
		}
	}
	for i, e := range engines {
		evs[i].Report = faceeval.Evaluate(e.Model, e.Version, items[i], cluster.Options{K: *knn, MaxDist: float32(*maxDist), MinSize: *minCluster})
		evs[i].Provider = e.Provider
		if out.Images > 0 {
			evs[i].DetectMSImage = float64(detT[i].Microseconds()) / 1000 / float64(out.Images)
		}
		if nFaces[i] > 0 {
			evs[i].EmbedMSFace = float64(embT[i].Microseconds()) / 1000 / float64(nFaces[i])
		}
	}
	out.Models = evs
	if *jsonOut == "-" {
		return writeJSON(os.Stdout, out)
	}
	printTable(out)
	if *jsonOut != "" {
		f, err := os.Create(*jsonOut)
		if err != nil {
			return err
		}
		defer f.Close()
		return writeJSON(f, out)
	}
	return nil
}

func printTable(o evalOutput) {
	fmt.Printf("%d images from %s", o.Images, o.Dir)
	if len(o.Skipped) > 0 {
		fmt.Printf(" (%d skipped)", len(o.Skipped))
	}
	fmt.Println()
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "MODEL\tPEOPLE\tFACES\tSAME mean\tDIFF mean\tD'\tTHRESH\tTPR/FPR\tTOP-1\tCLUSTERS\tPURITY\tFRAG\tUNCLUST\tDETECT ms/img\tEMBED ms/face\tEP")
	for _, m := range o.Models {
		fmt.Fprintf(tw, "%s\t%d\t%d\t%.3f\t%.3f\t%.2f\t%.3f\t%.2f/%.2f\t%d/%d=%.3f\t%d\t%.3f\t%.2f\t%.2f\t%.1f\t%.1f\t%s\n",
			m.Model, m.People, m.Faces, m.Same.Mean, m.Diff.Mean, m.DPrime, m.Threshold, m.TPR, m.FPR,
			m.Top1.Correct, m.Top1.Total, m.Top1.Accuracy, m.Clusters.Count, m.Clusters.Purity, m.Clusters.Fragmentation,
			m.Clusters.Unclustered, m.DetectMSImage, m.EmbedMSFace, m.Provider)
	}
	tw.Flush()
	fmt.Println()
	tw = tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "MODEL\tSAME min\tp5\tmedian\tp95\tmax\tDIFF min\tp5\tmedian\tp95\tmax\tNO-FACE imgs")
	for _, m := range o.Models {
		s, d := m.Same, m.Diff
		fmt.Fprintf(tw, "%s\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%d\n",
			m.Model, s.Min, s.P5, s.Median, s.P95, s.Max, d.Min, d.P5, d.Median, d.P95, d.Max, m.NoFace)
	}
	tw.Flush()
}
