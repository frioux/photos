package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/frioux/photos/runner/internal/decode"
	"github.com/frioux/photos/runner/internal/render"
)

func cmdRender(_ context.Context, args []string) error {
	var c common
	fs := newFlags("render", &c)
	out := fs.String("out", ".", "directory for the renders")
	pos, err := parse(fs, args)
	if err != nil {
		return err
	}
	if len(pos) != 1 {
		return fmt.Errorf("usage: runner render <file> [-out dir]")
	}
	t0 := time.Now()
	img, err := decode.Open(pos[0])
	if err != nil {
		return err
	}
	type file struct {
		Size   string  `json:"size"`
		Path   string  `json:"path"`
		Width  int     `json:"width"`
		Height int     `json:"height"`
		Bytes  int     `json:"bytes"`
		MS     float64 `json:"ms"`
	}
	res := struct {
		Source   string      `json:"source"`
		Meta     decode.Meta `json:"meta"`
		DecodeMS float64     `json:"decode_ms"`
		Files    []file      `json:"files"`
	}{Source: pos[0], Meta: img.Meta, DecodeMS: float64(time.Since(t0).Microseconds()) / 1000}
	if err := os.MkdirAll(*out, 0o755); err != nil {
		return err
	}
	base := strings.TrimSuffix(filepath.Base(pos[0]), filepath.Ext(pos[0]))
	for _, s := range []render.Size{render.Lg, render.Sm} {
		t0 = time.Now()
		data, w, h, err := render.JPEG(img.RGBA, s)
		if err != nil {
			return err
		}
		p := filepath.Join(*out, base+"."+s.Name+".jpg")
		if err := os.WriteFile(p, data, 0o644); err != nil {
			return err
		}
		res.Files = append(res.Files, file{s.Name, p, w, h, len(data), float64(time.Since(t0).Microseconds()) / 1000})
	}
	return writeJSON(os.Stdout, res)
}
