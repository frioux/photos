// Package render makes the lg and sm JPEG thumbnails for files Dropbox
// cannot thumbnail.
package render

import (
	"bytes"
	"image"
	"image/jpeg"

	"golang.org/x/image/draw"
)

// Size is a named thumbnail size.
type Size struct {
	Name     string
	LongEdge int
	Quality  int
}

var (
	Lg = Size{"lg", 2048, 85}
	Sm = Size{"sm", 640, 80}
)

// Resize scales img so its long edge is at most edge, keeping its aspect
// ratio. It never enlarges.
func Resize(img *image.RGBA, edge int) *image.RGBA {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	long := max(w, h)
	if long <= edge {
		return img
	}
	nw, nh := max(1, w*edge/long), max(1, h*edge/long)
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	// Catmull-Rom widens its kernel when shrinking, so large reductions are
	// filtered rather than aliased.
	draw.CatmullRom.Scale(dst, dst.Bounds(), img, img.Bounds(), draw.Src, nil)
	return dst
}

// JPEG renders img at the given size and returns the encoded bytes and the
// rendered dimensions.
func JPEG(img *image.RGBA, s Size) (data []byte, w, h int, err error) {
	r := Resize(img, s.LongEdge)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, r, &jpeg.Options{Quality: s.Quality}); err != nil {
		return nil, 0, 0, err
	}
	return buf.Bytes(), r.Bounds().Dx(), r.Bounds().Dy(), nil
}
