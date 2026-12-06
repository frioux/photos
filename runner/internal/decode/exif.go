package decode

import (
	"bytes"
	"encoding/binary"
	"strings"
	"time"
)

// A small EXIF reader. goexif is not used because it drops the OffsetTime*
// tags, which are what say where in the world a capture time was written.

// tiffBlock finds the TIFF structure holding the EXIF data in a JPEG, TIFF,
// HEIC, WebP or PNG file.
func tiffBlock(data []byte) []byte {
	isTIFF := func(b []byte) bool {
		return bytes.HasPrefix(b, []byte("II*\x00")) || bytes.HasPrefix(b, []byte("MM\x00*"))
	}
	if isTIFF(data) {
		return data
	}
	// The Exif item of HEIC and AVIF, found through the file's own item tables.
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		if b := heicExif(data); len(b) >= 8 && isTIFF(b) {
			return b
		}
	}
	// JPEG APP1, and the fallback for HEIC: "Exif\0\0" then the TIFF header.
	for from := 0; ; {
		i := bytes.Index(data[from:], []byte("Exif\x00\x00"))
		if i < 0 {
			break
		}
		i += from + 6
		if i+4 <= len(data) && isTIFF(data[i:]) {
			return data[i:]
		}
		from = i
	}
	// WebP "EXIF" and PNG "eXIf" chunks hold the bare TIFF structure. A WebP
	// chunk is the fourcc then a 4-byte size, so the TIFF starts 8 bytes in;
	// a PNG chunk is the length before the type, so it starts 4 bytes in.
	for _, c := range []struct {
		tag  string
		skip int
	}{{"EXIF", 8}, {"eXIf", 4}} {
		if i := bytes.Index(data, []byte(c.tag)); i >= 0 && i+c.skip < len(data) && isTIFF(data[i+c.skip:]) {
			return data[i+c.skip:]
		}
	}
	return nil
}

type tiffReader struct {
	b  []byte
	bo binary.ByteOrder
}

type entry struct {
	typ, count uint16 // count truncated: only small counts matter here
	raw        uint32 // count as read
	val        []byte // the value bytes, wherever stored
}

func (r *tiffReader) ifd(off uint32) map[uint16]entry {
	out := map[uint16]entry{}
	if int64(off)+2 > int64(len(r.b)) {
		return out
	}
	n := int(r.bo.Uint16(r.b[off:]))
	sizes := map[uint16]uint32{1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8}
	for i := 0; i < n; i++ {
		p := int(off) + 2 + i*12
		if p+12 > len(r.b) {
			break
		}
		tag, typ, cnt := r.bo.Uint16(r.b[p:]), r.bo.Uint16(r.b[p+2:]), r.bo.Uint32(r.b[p+4:])
		size := uint64(sizes[typ]) * uint64(cnt)
		if size == 0 || size > 1<<20 {
			continue
		}
		var val []byte
		if size <= 4 {
			val = r.b[p+8 : p+8+int(size)]
		} else {
			vo := uint64(r.bo.Uint32(r.b[p+8:]))
			if vo+size > uint64(len(r.b)) {
				continue
			}
			val = r.b[vo : vo+size]
		}
		out[tag] = entry{typ: typ, raw: cnt, val: val}
	}
	return out
}

func (r *tiffReader) uint(e entry) (uint32, bool) {
	switch {
	case e.typ == 3 && len(e.val) >= 2:
		return uint32(r.bo.Uint16(e.val)), true
	case e.typ == 4 && len(e.val) >= 4:
		return r.bo.Uint32(e.val), true
	}
	return 0, false
}

func (r *tiffReader) text(e entry) string {
	if e.typ != 2 {
		return ""
	}
	return strings.TrimSpace(strings.Trim(string(e.val), "\x00"))
}

// triple reads three rationals.
func (r *tiffReader) triple(e entry) ([3]float64, bool) {
	var v [3]float64
	if e.typ != 5 || len(e.val) < 24 {
		return v, false
	}
	for i := range v {
		num, den := r.bo.Uint32(e.val[i*8:]), r.bo.Uint32(e.val[i*8+4:])
		if den == 0 {
			return v, false
		}
		v[i] = float64(num) / float64(den)
	}
	return v, true
}

// degrees reads three rationals as degrees, minutes, seconds.
func (r *tiffReader) degrees(e entry) (float64, bool) {
	v, ok := r.triple(e)
	return v[0] + v[1]/60 + v[2]/3600, ok
}

func readExif(data []byte, m *Meta) {
	b := tiffBlock(data)
	if len(b) < 8 {
		return
	}
	r := &tiffReader{b: b}
	if b[0] == 'I' {
		r.bo = binary.LittleEndian
	} else {
		r.bo = binary.BigEndian
	}
	ifd0 := r.ifd(r.bo.Uint32(b[4:]))
	if e, ok := ifd0[0x0112]; ok {
		if o, ok := r.uint(e); ok && o >= 1 && o <= 8 {
			m.Orientation = int(o)
		}
	}
	var exifIFD map[uint16]entry
	if e, ok := ifd0[0x8769]; ok {
		if off, ok := r.uint(e); ok {
			exifIFD = r.ifd(off)
		}
	}
	wall := func(e entry, ok bool) string {
		t, err := time.Parse("2006:01:02 15:04:05", r.text(e))
		if !ok || err != nil || t.Year() < 1900 {
			return ""
		}
		return t.Format("2006-01-02T15:04:05")
	}
	e, ok := exifIFD[0x9003]
	m.ExifOriginal = wall(e, ok)
	e, ok = exifIFD[0x9004]
	m.ExifDigitized = wall(e, ok)
	e, ok = ifd0[0x0132]
	m.ExifModified = wall(e, ok)
	// The offset of the original, else of the digitized, else of the file's own time.
	for _, tag := range []uint16{0x9011, 0x9012, 0x9010} {
		if oe, ok := exifIFD[tag]; ok {
			if off := r.text(oe); validOffset(off) {
				m.UTCOffset = off
				break
			}
		}
	}
	if e, ok := ifd0[0x8825]; ok {
		if off, ok := r.uint(e); ok {
			g := r.ifd(off)
			m.GPSTime = r.gpsTime(g)
			lat, ok1 := r.degrees(g[0x0002])
			lon, ok2 := r.degrees(g[0x0004])
			if ok1 && ok2 && (lat != 0 || lon != 0) {
				if r.text(g[0x0001]) == "S" {
					lat = -lat
				}
				if r.text(g[0x0003]) == "W" {
					lon = -lon
				}
				m.GPS = &GPS{Lat: lat, Lon: lon}
			}
		}
	}
}

// gpsTime is the GPS date and time of day as UTC, "2006-01-02T15:04:05Z", or
// "" unless both are present and valid.
func (r *tiffReader) gpsTime(g map[uint16]entry) string {
	d, err := time.Parse("2006:01:02", r.text(g[0x001D]))
	hms, ok := r.triple(g[0x0007])
	if err != nil || !ok || d.Year() < 1900 {
		return ""
	}
	for i, max := range [3]float64{24, 60, 60} {
		if hms[i] < 0 || hms[i] >= max {
			return ""
		}
	}
	t := d.Add(time.Duration(hms[0])*time.Hour + time.Duration(hms[1])*time.Minute + time.Duration(hms[2])*time.Second)
	return t.Format("2006-01-02T15:04:05Z")
}

func validOffset(s string) bool {
	if len(s) != 6 || (s[0] != '+' && s[0] != '-') || s[3] != ':' {
		return false
	}
	_, err := time.Parse("-07:00", s)
	return err == nil
}
