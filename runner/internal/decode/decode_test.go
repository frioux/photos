package decode

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOrientMapsCorners(t *testing.T) {
	// 3x2 image with distinct pixels; check where the top-left pixel lands.
	src := image.NewRGBA(image.Rect(0, 0, 3, 2))
	for y := 0; y < 2; y++ {
		for x := 0; x < 3; x++ {
			src.SetRGBA(x, y, color.RGBA{uint8(10 * (y*3 + x + 1)), 0, 0, 255})
		}
	}
	tl := color.RGBA{10, 0, 0, 255}
	cases := []struct {
		o, w, h, x, y int
	}{{2, 3, 2, 2, 0}, {3, 3, 2, 2, 1}, {4, 3, 2, 0, 1}, {5, 2, 3, 0, 0}, {6, 2, 3, 1, 0}, {7, 2, 3, 1, 2}, {8, 2, 3, 0, 2}}
	for _, c := range cases {
		got := orient(src, c.o)
		if got.Bounds().Dx() != c.w || got.Bounds().Dy() != c.h {
			t.Errorf("o=%d: size %v", c.o, got.Bounds())
			continue
		}
		if got.RGBAAt(c.x, c.y) != tl {
			t.Errorf("o=%d: top-left pixel not at (%d,%d)", c.o, c.x, c.y)
		}
	}
}

func TestPNGAndAlpha(t *testing.T) {
	im := image.NewNRGBA(image.Rect(0, 0, 4, 4)) // fully transparent
	var buf bytes.Buffer
	png.Encode(&buf, im)
	got, err := Decode(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if got.Meta.Format != "png" || got.RGBA.RGBAAt(0, 0) != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("%+v %v", got.Meta, got.RGBA.RGBAAt(0, 0))
	}
}

func TestUnknown(t *testing.T) {
	if _, err := Decode([]byte("not an image")); err == nil {
		t.Fatal("expected error")
	}
}

func TestJPEGWithoutExif(t *testing.T) {
	var buf bytes.Buffer
	jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 8, 6)), nil)
	got, err := Decode(buf.Bytes())
	if err != nil || got.Meta.Orientation != 0 || got.Meta.TakenLocal != "" || got.Meta.GPS != nil || got.Meta.Width != 8 {
		t.Fatalf("%v %+v", err, got)
	}
}

func TestValidOffset(t *testing.T) {
	for s, want := range map[string]bool{"+02:00": true, "-07:30": true, "02:00": false, "": false, "+2:00": false} {
		if validOffset(s) != want {
			t.Errorf("%q", s)
		}
	}
}

// The iPhone 12 Pro original has coded size 4032x3024, an irot box and EXIF
// Orientation 8 or 6. The decoder must return it upright (3024x4032), once.
func TestRealIPhoneHEIC(t *testing.T) {
	p := filepath.Join("..", "..", "testdata", "iphone12pro_greyhounds.heic")
	if _, err := os.Stat(p); err != nil {
		t.Skip("fixture missing: " + p)
	}
	img, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	m := img.Meta
	if m.Format != "heic" || m.Width != 3024 || m.Height != 4032 {
		t.Fatalf("meta %+v", m)
	}
	if m.Orientation != 8 && m.Orientation != 6 || m.Rotated {
		t.Fatalf("orientation %+v", m)
	}
	if m.TakenLocal != "2023-09-28T09:44:03" || m.UTCOffset != "+02:00" {
		t.Fatalf("time %+v", m)
	}
	if m.GPS == nil || m.GPS.Lat < 41.8 || m.GPS.Lat > 41.9 || m.GPS.Lon < 3.1 || m.GPS.Lon > 3.2 {
		t.Fatalf("gps %+v", m.GPS)
	}
}

// jpegWithExif builds a JPEG of size w x h whose EXIF has the given
// orientation, a DateTimeOriginal with offset and a GPS position.
func jpegWithExif(t *testing.T, w, h, orientation int) []byte {
	le := binary.LittleEndian
	var b bytes.Buffer
	b.WriteString("II*\x00")
	binary.Write(&b, le, uint32(8))
	ent := func(tag, typ uint16, cnt, val uint32) {
		binary.Write(&b, le, tag)
		binary.Write(&b, le, typ)
		binary.Write(&b, le, cnt)
		binary.Write(&b, le, val)
	}
	// IFD0 at 8: 3 entries -> 2+36+4 = 42, ends at 50.
	binary.Write(&b, le, uint16(3))
	ent(0x0112, 3, 1, uint32(orientation))
	ent(0x8769, 4, 1, 50)
	ent(0x8825, 4, 1, 50+2+2*12+4+20+7)
	binary.Write(&b, le, uint32(0))
	// Exif IFD at 50: DateTimeOriginal (20 bytes) and OffsetTimeOriginal (7).
	dataAt := uint32(50 + 2 + 2*12 + 4)
	binary.Write(&b, le, uint16(2))
	ent(0x9003, 2, 20, dataAt)
	ent(0x9011, 2, 7, dataAt+20)
	binary.Write(&b, le, uint32(0))
	b.WriteString("2021:07:04 13:05:09\x00")
	b.WriteString("-07:00\x00")
	// GPS IFD: N 10.5 (10 30 0), W 20.25 (20 15 0).
	gpsAt := b.Len()
	binary.Write(&b, le, uint16(4))
	base := uint32(gpsAt + 2 + 4*12 + 4)
	ent(0x0001, 2, 2, uint32('N'))
	ent(0x0002, 5, 3, base)
	ent(0x0003, 2, 2, uint32('W'))
	ent(0x0004, 5, 3, base+24)
	binary.Write(&b, le, uint32(0))
	for _, v := range []uint32{10, 1, 30, 1, 0, 1, 20, 1, 15, 1, 0, 1} {
		binary.Write(&b, le, v)
	}
	seg := append([]byte("Exif\x00\x00"), b.Bytes()...)
	var plain bytes.Buffer
	if err := jpeg.Encode(&plain, image.NewRGBA(image.Rect(0, 0, w, h)), nil); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	out.Write([]byte{0xFF, 0xD8, 0xFF, 0xE1, byte((len(seg) + 2) >> 8), byte(len(seg) + 2)})
	out.Write(seg)
	out.Write(plain.Bytes()[2:])
	return out.Bytes()
}

func TestJPEGExif(t *testing.T) {
	got, err := Decode(jpegWithExif(t, 40, 20, 6))
	if err != nil {
		t.Fatal(err)
	}
	m := got.Meta
	if m.Width != 20 || m.Height != 40 || !m.Rotated || m.Orientation != 6 {
		t.Fatalf("%+v", m)
	}
	if m.TakenLocal != "2021-07-04T13:05:09" || m.UTCOffset != "-07:00" {
		t.Fatalf("%+v", m)
	}
	if m.GPS == nil || m.GPS.Lat != 10.5 || m.GPS.Lon != -20.25 {
		t.Fatalf("%+v", m.GPS)
	}
}

func TestRefusesHugePicturesBeforeDecoding(t *testing.T) {
	var buf bytes.Buffer
	jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 8, 6)), nil)
	data := buf.Bytes()
	i := bytes.Index(data, []byte{0xFF, 0xC0}) // SOF0: marker, length, precision, height, width
	if i < 0 {
		t.Fatal("no SOF0")
	}
	binary.BigEndian.PutUint16(data[i+5:], 12000)
	binary.BigEndian.PutUint16(data[i+7:], 12000)
	if _, err := Decode(data); err == nil || !strings.Contains(err.Error(), "pixels") {
		t.Fatalf("a 144 MP jpeg: %v", err)
	}
}
