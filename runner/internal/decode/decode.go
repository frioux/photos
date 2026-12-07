// Package decode turns an image file into an upright RGBA image plus the
// metadata the index keeps: capture time, GPS and dimensions.
package decode

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"

	"github.com/gen2brain/heic"
	_ "golang.org/x/image/bmp"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

// MaxFileBytes caps what Open reads.
const MaxFileBytes = 512 << 20

// MaxPixels caps the size of a picture before any pixel is allocated: 120 MP is
// 480 MB of RGBA. Orientation is applied in place, so a rotated photo holds no second copy.
const MaxPixels = 120_000_000

// GPS is a position from EXIF.
type GPS struct {
	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
}

// Meta is what the file says about itself. Unknown is nil or zero, never a
// made-up value.
type Meta struct {
	Format string `json:"format"`
	// Width and Height are of the oriented image.
	Width  int `json:"width"`
	Height int `json:"height"`
	// Orientation is the EXIF value (1-8), 0 when absent.
	Orientation int `json:"orientation"`
	// Rotated is true when this package rotated or flipped the pixels for
	// Orientation. HEIC files are rotated by the decoder (irot box) and the
	// EXIF value is not applied a second time.
	Rotated bool `json:"rotated"`
	// ExifOriginal, ExifDigitized and ExifModified are the DateTimeOriginal,
	// DateTimeDigitized and DateTime tags as written (wall clock,
	// "2006-01-02T15:04:05"), empty when absent.
	ExifOriginal  string `json:"exif_original,omitempty"`
	ExifDigitized string `json:"exif_digitized,omitempty"`
	ExifModified  string `json:"exif_modified,omitempty"`
	// UTCOffset is "+02:00" when the file records it.
	UTCOffset string `json:"utc_offset,omitempty"`
	// GPSTime is the GPS clock as true UTC, "2006-01-02T15:04:05Z".
	GPSTime string `json:"gps_time,omitempty"`
	GPS     *GPS   `json:"gps,omitempty"`
}

// Image is a decoded, upright picture.
type Image struct {
	RGBA *image.RGBA
	Meta Meta
}

// ErrNotImage marks an error that is about the file's bytes (too large, or not a picture any decoder reads), as
// opposed to failing to read it: only these will never fix themselves.
var ErrNotImage = errors.New("not a decodable image")

// Open reads and decodes a file. Errors that are the file's own fault wrap ErrNotImage; a failed open or read does not.
func Open(path string) (*Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > MaxFileBytes {
		return nil, fmt.Errorf("%w: %s: larger than %d bytes", ErrNotImage, path, MaxFileBytes)
	}
	img, err := Decode(data)
	if err != nil {
		return nil, fmt.Errorf("%w: %s: %w", ErrNotImage, path, err)
	}
	return img, nil
}

func isHEIF(data []byte) bool {
	if len(data) < 12 || string(data[4:8]) != "ftyp" {
		return false
	}
	switch string(data[8:12]) {
	case "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1":
		return true
	}
	return false
}

// Decode decodes image bytes in any supported format, applying EXIF
// orientation.
func Decode(data []byte) (*Image, error) { return decode(data, true) }

// DecodeUpright decodes a picture that is already upright, such as a thumbnail
// the Worker holds: EXIF orientation is read but not applied.
func DecodeUpright(data []byte) (*Image, error) { return decode(data, false) }

func decode(data []byte, applyOrientation bool) (*Image, error) {
	var src image.Image
	var format string
	var err error
	heif := isHEIF(data)
	var cfg image.Config
	if heif {
		cfg, err = heic.DecodeConfig(bytes.NewReader(data))
	} else {
		cfg, _, err = image.DecodeConfig(bytes.NewReader(data))
	}
	if err != nil {
		return nil, fmt.Errorf("decode: %w", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > MaxPixels {
		return nil, fmt.Errorf("decode: %dx%d is over %d pixels", cfg.Width, cfg.Height, MaxPixels)
	}
	if heif {
		src, err = heic.Decode(bytes.NewReader(data))
		format = "heic"
	} else {
		src, format, err = image.Decode(bytes.NewReader(data))
	}
	if err != nil {
		return nil, fmt.Errorf("decode: %w", err)
	}
	meta := Meta{Format: format}
	readExif(data, &meta)
	rgba := toRGBA(src)
	// HEIF carries its rotation in an irot box, which the decoder applies.
	if applyOrientation && !heif && meta.Orientation > 1 && meta.Orientation <= 8 {
		rgba = orient(rgba, meta.Orientation)
		meta.Rotated = true
	}
	meta.Width, meta.Height = rgba.Bounds().Dx(), rgba.Bounds().Dy()
	return &Image{RGBA: rgba, Meta: meta}, nil
}

// toRGBA converts to a zero-origin RGBA, flattening transparency onto white.
func toRGBA(src image.Image) *image.RGBA {
	b := src.Bounds()
	if r, ok := src.(*image.RGBA); ok && b.Min == (image.Point{}) {
		return r
	}
	dst := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	opaque := false
	if o, ok := src.(interface{ Opaque() bool }); ok {
		opaque = o.Opaque()
	}
	if !opaque {
		draw.Draw(dst, dst.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Over)
	} else {
		draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	}
	return dst
}

// orient applies an EXIF orientation value to produce an upright image. The pixels are moved inside the
// slice they are in: a flip swaps pixels in pairs, and a quarter turn is a transpose (every pixel follows its
// cycle, a bitmap of one bit per pixel marking those done) and a flip. No second full-size copy is made.
func orient(src *image.RGBA, o int) *image.RGBA {
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	pix := src.Pix[:src.Stride*(h-1)+w*4]
	if src.Stride != w*4 { // pack the rows, front to back, so the picture is one run of w*h pixels
		for y := 1; y < h; y++ {
			copy(pix[y*w*4:], src.Pix[y*src.Stride:y*src.Stride+w*4])
		}
	}
	pix = pix[:w*h*4]
	nw, nh := w, h
	if o >= 5 {
		transpose(pix, w, h)
		nw, nh = h, w
	}
	switch o {
	case 2, 6:
		flipX(pix, nw, nh)
	case 3, 7:
		flipX(pix, nw, nh)
		flipY(pix, nw, nh)
	case 4, 8:
		flipY(pix, nw, nh)
	}
	return &image.RGBA{Pix: pix, Stride: nw * 4, Rect: image.Rect(0, 0, nw, nh)}
}

// flipX mirrors every row of a w x h picture.
func flipX(pix []byte, w, h int) {
	for y := 0; y < h; y++ {
		row := pix[y*w*4 : (y+1)*w*4]
		for a, b := 0, w-1; a < b; a, b = a+1, b-1 {
			for k := 0; k < 4; k++ {
				row[a*4+k], row[b*4+k] = row[b*4+k], row[a*4+k]
			}
		}
	}
}

// flipY mirrors the rows of a w x h picture.
func flipY(pix []byte, w, h int) {
	n := w * 4
	tmp := make([]byte, n)
	for a, b := 0, h-1; a < b; a, b = a+1, b-1 {
		ra, rb := pix[a*n:(a+1)*n], pix[b*n:(b+1)*n]
		copy(tmp, ra)
		copy(ra, rb)
		copy(rb, tmp)
	}
}

// transpose turns a w x h picture into an h x w one in place. The pixel at index s = y*w+x belongs at
// x*h+y = s*h mod (w*h-1); the first and last pixels stay.
func transpose(pix []byte, w, h int) {
	n := w * h
	if n < 2 {
		return
	}
	done := make([]uint64, (n+63)/64)
	for start := 1; start < n-1; start++ {
		if done[start/64]&(1<<(start%64)) != 0 {
			continue
		}
		var carry [4]byte
		copy(carry[:], pix[start*4:start*4+4])
		for s := start; ; {
			d := int(int64(s) * int64(h) % int64(n-1))
			done[s/64] |= 1 << (s % 64)
			var next [4]byte
			copy(next[:], pix[d*4:d*4+4])
			copy(pix[d*4:d*4+4], carry[:])
			carry = next
			s = d
			if s == start {
				break
			}
		}
	}
}
