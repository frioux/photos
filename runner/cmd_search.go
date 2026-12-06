package main

import (
	"context"
	"fmt"
	"os"
	"sort"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/pipeline"
	"github.com/frioux/photos/runner/internal/render"
	"github.com/frioux/photos/runner/internal/siglip"
)

func cmdSearch(ctx context.Context, args []string) error {
	var c common
	fs := newFlags("search", &c)
	top := fs.Int("top", 10, "how many results")
	pos, err := parse(fs, args)
	if err != nil {
		return err
	}
	if len(pos) != 2 {
		return fmt.Errorf(`usage: runner search <dir> "<query>" [-top n]`)
	}
	files, err := pipeline.Expand(pos[:1])
	if err != nil {
		return err
	}
	if err := c.initORT(); err != nil {
		return err
	}
	e, err := siglip.Load(ctx, c.store(), "siglip2_base")
	if err != nil {
		return err
	}
	defer e.Close()
	type hit struct {
		Path  string  `json:"path"`
		Score float32 `json:"score"`
	}
	var vecs [][]float32
	var paths []string
	var failed []map[string]string
	for _, f := range files {
		if ctx.Err() != nil {
			break
		}
		img, err := decode.Open(f)
		if err != nil {
			failed = append(failed, map[string]string{"path": f, "error": err.Error()})
			continue
		}
		v, _, err := e.EmbedImage(render.Resize(img.RGBA, render.Lg.LongEdge))
		if err != nil {
			return err
		}
		vecs, paths = append(vecs, v), append(paths, f)
	}
	q, err := e.EmbedText(pos[1])
	if err != nil {
		return err
	}
	nn := cluster.Nearest(q, vecs, *top, nil)
	sort.SliceStable(nn, func(i, j int) bool { return nn[i].Sim > nn[j].Sim })
	hits := []hit{}
	for _, n := range nn {
		hits = append(hits, hit{paths[n.Index], n.Sim})
	}
	return writeJSON(os.Stdout, map[string]any{
		"query": pos[1], "model": e.Model, "version": e.Version, "provider": e.Provider,
		"images": len(vecs), "results": hits, "failed": failed,
	})
}
