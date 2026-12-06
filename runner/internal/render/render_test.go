package render

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"testing"
)

func TestSizes(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 4000, 3000))
	for _, c := range []struct {
		s    Size
		w, h int
	}{{Lg, 2048, 1536}, {Sm, 640, 480}} {
		data, w, h, err := JPEG(img, c.s)
		if err != nil || w != c.w || h != c.h {
			t.Fatalf("%s: %v %dx%d", c.s.Name, err, w, h)
		}
		got, err := jpeg.Decode(bytes.NewReader(data))
		if err != nil || got.Bounds().Dx() != c.w {
			t.Fatalf("%s: decode %v", c.s.Name, err)
		}
	}
}

func TestNoUpscaleAndPortrait(t *testing.T) {
	small := image.NewRGBA(image.Rect(0, 0, 100, 50))
	if Resize(small, 640) != small {
		t.Fatal("enlarged")
	}
	_, w, h, _ := JPEG(image.NewRGBA(image.Rect(0, 0, 3024, 4032)), Sm)
	if w != 480 || h != 640 {
		t.Fatalf("%dx%d", w, h)
	}
}

func TestShrinkAveragesRatherThanAliases(t *testing.T) {
	// A one-pixel checkerboard shrunk 8x must come out mid-grey.
	img := image.NewRGBA(image.Rect(0, 0, 1280, 1280))
	for y := 0; y < 1280; y++ {
		for x := 0; x < 1280; x++ {
			v := uint8(0)
			if (x+y)%2 == 0 {
				v = 255
			}
			img.SetRGBA(x, y, color.RGBA{v, v, v, 255})
		}
	}
	got := Resize(img, 160).RGBAAt(80, 80)
	if got.R < 100 || got.R > 155 {
		t.Fatalf("aliased: %v", got)
	}
}
