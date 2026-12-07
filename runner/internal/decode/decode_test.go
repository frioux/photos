package decode

import (
	"bytes"
	"encoding/binary"
	"errors"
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
		got := orient(cloneRGBA(src), c.o)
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
	if err != nil || got.Meta.Orientation != 0 || got.Meta.ExifOriginal != "" || got.Meta.GPSTime != "" || got.Meta.GPS != nil || got.Meta.Width != 8 {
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
	// exiftool reads the same three dates and offset; the file has a GPSDateStamp but no GPSTimeStamp.
	if m.ExifOriginal != "2023-09-28T09:44:03" || m.ExifDigitized != "2023-09-28T09:44:03" || m.ExifModified != "2023-09-28T09:44:03" || m.UTCOffset != "+02:00" || m.GPSTime != "" {
		t.Fatalf("time %+v", m)
	}
	// The item tables find the same TIFF block as the byte scan.
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if b := heicExif(data); len(b) < 8 || string(b[:2]) != "MM" {
		t.Fatalf("heicExif found %d bytes", len(b))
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
	// IFD0 at 8: 4 entries -> 2+48+4 = 54, ends at 62: DateTime (20 bytes) follows.
	binary.Write(&b, le, uint16(4))
	ent(0x0112, 3, 1, uint32(orientation))
	ent(0x0132, 2, 20, 62)
	ent(0x8769, 4, 1, 82)
	ent(0x8825, 4, 1, 82+2+4*12+4+20+20+7+7)
	binary.Write(&b, le, uint32(0))
	b.WriteString("2021:07:06 08:00:00\x00")
	// Exif IFD at 82: DateTimeOriginal, DateTimeDigitized (20 bytes each),
	// OffsetTimeOriginal (7) and OffsetTime, which loses to it.
	dataAt := uint32(82 + 2 + 4*12 + 4)
	binary.Write(&b, le, uint16(4))
	ent(0x9003, 2, 20, dataAt)
	ent(0x9004, 2, 20, dataAt+20)
	ent(0x9010, 2, 7, dataAt+47)
	ent(0x9011, 2, 7, dataAt+40)
	binary.Write(&b, le, uint32(0))
	b.WriteString("2021:07:04 13:05:09\x00")
	b.WriteString("2021:07:05 10:00:00\x00")
	b.WriteString("-07:00\x00")
	b.WriteString("+01:00\x00")
	// GPS IFD: N 10.5 (10 30 0), W 20.25 (20 15 0), 2021:07:04 20:05:09.7 UTC.
	gpsAt := b.Len()
	binary.Write(&b, le, uint16(6))
	base := uint32(gpsAt + 2 + 6*12 + 4)
	ent(0x0001, 2, 2, uint32('N'))
	ent(0x0002, 5, 3, base)
	ent(0x0003, 2, 2, uint32('W'))
	ent(0x0004, 5, 3, base+24)
	ent(0x0007, 5, 3, base+48)
	ent(0x001D, 2, 11, base+72)
	binary.Write(&b, le, uint32(0))
	for _, v := range []uint32{10, 1, 30, 1, 0, 1, 20, 1, 15, 1, 0, 1, 20, 1, 5, 1, 97, 10} {
		binary.Write(&b, le, v)
	}
	b.WriteString("2021:07:04\x00")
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
	if m.ExifOriginal != "2021-07-04T13:05:09" || m.ExifDigitized != "2021-07-05T10:00:00" || m.ExifModified != "2021-07-06T08:00:00" || m.UTCOffset != "-07:00" {
		t.Fatalf("%+v", m)
	}
	if m.GPSTime != "2021-07-04T20:05:09Z" {
		t.Fatalf("gps time %q", m.GPSTime)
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

// A HEIC whose Exif item has a zero tiff-header offset has no "Exif\0\0" prefix for a scan to find.
func TestHEICExifItemWithoutPrefix(t *testing.T) {
	tiff := []byte("MM\x00*\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00")
	be32 := func(v int) []byte { return binary.BigEndian.AppendUint32(nil, uint32(v)) }
	mk := func(typ string, body ...[]byte) []byte {
		b := bytes.Join(body, nil)
		return append(append(be32(8+len(b)), typ...), b...)
	}
	infe := mk("infe", []byte{2, 0, 0, 0, 0, 7, 0, 0}, []byte("Exif"), []byte{0})
	iinf := mk("iinf", []byte{0, 0, 0, 0, 0, 1}, infe)
	build := func(offset int) []byte {
		// iloc v1: offset_size 4, length_size 4, base_offset_size 0, 1 item (id 7, method 0, 1 extent).
		iloc := mk("iloc", []byte{1, 0, 0, 0, 0x44, 0x00, 0, 1, 0, 7, 0, 0, 0, 0, 0, 1}, be32(offset), be32(4+len(tiff)))
		ftyp := mk("ftyp", []byte("heic\x00\x00\x00\x00heic"))
		meta := mk("meta", []byte{0, 0, 0, 0}, iinf, iloc)
		payload := append(be32(0), tiff...)
		return append(append(ftyp, meta...), payload...)
	}
	probe := build(0)
	data := build(len(probe) - 4 - len(tiff))
	if got := heicExif(data); !bytes.Equal(got, tiff) {
		t.Fatalf("got %q", got)
	}
	if got := tiffBlock(data); !bytes.Equal(got, tiff) {
		t.Fatalf("tiffBlock %q", got)
	}
	// Truncated at every length, and with every byte flipped: no panic.
	for n := range data {
		heicExif(data[:n])
		tiffBlock(data[:n])
	}
	for i := range data {
		d := append([]byte(nil), data...)
		d[i] ^= 0xFF
		heicExif(d)
		tiffBlock(d)
	}
}

func TestHEICExifOfTheFixtureSurvivesTruncation(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "iphone12pro_greyhounds.heic"))
	if err != nil {
		t.Skip("fixture missing")
	}
	for n := 0; n < 8192; n += 7 {
		heicExif(data[:n])
	}
}

func TestPNGAndWebPExifChunks(t *testing.T) {
	// A big-endian TIFF with Orientation 6 and DateTime in IFD0.
	date := "2021:07:04 13:05:09\x00"
	tiff := []byte("MM\x00*\x00\x00\x00\x08\x00\x02")
	tiff = append(tiff, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0)     // Orientation = 6
	tiff = append(tiff, 0x01, 0x32, 0, 2, 0, 0, 0, 20, 0, 0, 0, 0x26) // DateTime at offset 38
	tiff = append(tiff, 0, 0, 0, 0)
	tiff = append(tiff, date...)
	be32 := func(v int) []byte { return binary.BigEndian.AppendUint32(nil, uint32(v)) }
	// PNG: length, type, data, CRC.
	png := append([]byte("\x89PNG\r\n\x1a\n"), be32(len(tiff))...)
	png = append(append(append(png, "eXIf"...), tiff...), 0, 0, 0, 0)
	if got := tiffBlock(png); !bytes.HasPrefix(got, tiff) {
		t.Fatalf("png: got %q", got)
	}
	// WebP: fourcc, little-endian size, data.
	webp := append([]byte("RIFF\x00\x00\x00\x00WEBPEXIF"), binary.LittleEndian.AppendUint32(nil, uint32(len(tiff)))...)
	webp = append(webp, tiff...)
	if got := tiffBlock(webp); !bytes.HasPrefix(got, tiff) {
		t.Fatalf("webp: got %q", got)
	}
}

// Only a file that is itself no picture is ErrNotImage; a file that cannot be read is the disk's trouble and is
// tried again.
func TestOpenSaysWhetherTheFileOrTheDiskIsAtFault(t *testing.T) {
	dir := t.TempDir()
	junk := filepath.Join(dir, "junk.jpg")
	if err := os.WriteFile(junk, []byte("this is not an image"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(junk); !errors.Is(err, ErrNotImage) {
		t.Errorf("a corrupt file: %v", err)
	}
	if _, err := Open(filepath.Join(dir, "gone.jpg")); err == nil || errors.Is(err, ErrNotImage) {
		t.Errorf("a missing file: %v", err)
	}
	if _, err := Open(dir); err == nil || errors.Is(err, ErrNotImage) {
		t.Errorf("a directory: %v", err)
	}
}

func cloneRGBA(src *image.RGBA) *image.RGBA {
	return &image.RGBA{Pix: append([]byte(nil), src.Pix...), Stride: src.Stride, Rect: src.Rect}
}

// orientCopy is how orient used to work: into a second buffer.
func orientCopy(src *image.RGBA, o int) *image.RGBA {
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	nw, nh := w, h
	if o >= 5 {
		nw, nh = h, w
	}
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			var dx, dy int
			switch o {
			case 2:
				dx, dy = w-1-x, y
			case 3:
				dx, dy = w-1-x, h-1-y
			case 4:
				dx, dy = x, h-1-y
			case 5:
				dx, dy = y, x
			case 6:
				dx, dy = h-1-y, x
			case 7:
				dx, dy = h-1-y, w-1-x
			case 8:
				dx, dy = y, w-1-x
			}
			dst.SetRGBA(dx, dy, src.RGBAAt(x, y))
		}
	}
	return dst
}

func TestOrientInPlaceMatchesACopyForEveryOrientation(t *testing.T) {
	for _, dims := range [][2]int{{1, 1}, {1, 5}, {5, 1}, {2, 2}, {3, 2}, {7, 4}, {13, 31}, {64, 65}} {
		w, h := dims[0], dims[1]
		src := image.NewRGBA(image.Rect(0, 0, w, h))
		for i := 0; i < w*h; i++ {
			src.Pix[i*4], src.Pix[i*4+1], src.Pix[i*4+2], src.Pix[i*4+3] = byte(i), byte(i>>8), byte(i*7), 255
		}
		for o := 2; o <= 8; o++ {
			want := orientCopy(src, o)
			got := orient(cloneRGBA(src), o)
			if got.Rect != want.Rect || got.Stride != want.Stride || !bytes.Equal(got.Pix, want.Pix) {
				t.Errorf("%dx%d o=%d: differs from the copy (got %v, want %v)", w, h, o, got.Rect, want.Rect)
			}
		}
	}
}

func TestOrientPacksARowPaddedImage(t *testing.T) {
	src := image.NewRGBA(image.Rect(0, 0, 3, 2))
	padded := &image.RGBA{Pix: make([]byte, 5*4*2), Stride: 5 * 4, Rect: src.Rect}
	for y := 0; y < 2; y++ {
		for x := 0; x < 3; x++ {
			c := color.RGBA{uint8(y*3 + x + 1), 9, 9, 255}
			src.SetRGBA(x, y, c)
			padded.SetRGBA(x, y, c)
		}
	}
	for _, o := range []int{3, 6} {
		if got, want := orient(cloneRGBA(padded), o), orientCopy(src, o); !bytes.Equal(got.Pix, want.Pix) {
			t.Errorf("o=%d: %v != %v", o, got.Pix, want.Pix)
		}
	}
}
