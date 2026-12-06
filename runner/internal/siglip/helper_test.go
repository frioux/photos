package siglip

import (
	"image"
	"image/color"
)

func imageForTest(r, g, b uint8) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, 300, 200))
	for y := 0; y < 200; y++ {
		for x := 0; x < 300; x++ {
			img.SetRGBA(x, y, color.RGBA{r, g, b, 255})
		}
	}
	return img
}
