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
	// JPEG APP1, and the Exif item of HEIC: "Exif\0\0" then the TIFF header.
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
	// WebP "EXIF" and PNG "eXIf" chunks hold the bare TIFF structure.
	for _, tag := range []string{"EXIF", "eXIf"} {
		if i := bytes.Index(data, []byte(tag)); i >= 0 && i+8 < len(data) && isTIFF(data[i+8:]) {
			return data[i+8:]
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

// degrees reads three rationals as degrees, minutes, seconds.
func (r *tiffReader) degrees(e entry) (float64, bool) {
	if e.typ != 5 || len(e.val) < 24 {
		return 0, false
	}
	var v [3]float64
	for i := range v {
		num, den := r.bo.Uint32(e.val[i*8:]), r.bo.Uint32(e.val[i*8+4:])
		if den == 0 {
			return 0, false
		}
		v[i] = float64(num) / float64(den)
	}
	return v[0] + v[1]/60 + v[2]/3600, true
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
	// DateTimeOriginal, DateTimeDigitized, DateTime, with their OffsetTime*.
	for _, c := range []struct {
		src      map[uint16]entry
		tag, off uint16
	}{{exifIFD, 0x9003, 0x9011}, {exifIFD, 0x9004, 0x9012}, {ifd0, 0x0132, 0x9010}} {
		e, ok := c.src[c.tag]
		if !ok {
			continue
		}
		t, err := time.Parse("2006:01:02 15:04:05", r.text(e))
		if err != nil || t.Year() < 1900 {
			continue
		}
		m.TakenLocal = t.Format("2006-01-02T15:04:05")
		if oe, ok := exifIFD[c.off]; ok {
			if off := r.text(oe); validOffset(off) {
				m.UTCOffset = off
			}
		}
		break
	}
	if e, ok := ifd0[0x8825]; ok {
		if off, ok := r.uint(e); ok {
			g := r.ifd(off)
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

func validOffset(s string) bool {
	if len(s) != 6 || (s[0] != '+' && s[0] != '-') || s[3] != ':' {
		return false
	}
	_, err := time.Parse("-07:00", s)
	return err == nil
}
