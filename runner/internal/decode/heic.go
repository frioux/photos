package decode

import "encoding/binary"

// heicExif finds the Exif item of an ISOBMFF file (HEIC, AVIF) the proper way:
// meta -> iinf/infe names the item of type "Exif", iloc says where it is, and
// the payload is a 4-byte offset to the TIFF header followed by the data. Any
// malformed or truncated box yields nil.

type box struct {
	typ  string
	body []byte
}

// boxes splits b into the boxes it holds, stopping at the first bad size.
func boxes(b []byte) []box {
	var out []box
	for len(b) >= 8 {
		size, hdr := uint64(binary.BigEndian.Uint32(b)), uint64(8)
		switch size {
		case 0:
			size = uint64(len(b))
		case 1:
			if len(b) < 16 {
				return out
			}
			size, hdr = binary.BigEndian.Uint64(b[8:]), 16
		}
		if size < hdr || size > uint64(len(b)) {
			return out
		}
		out = append(out, box{string(b[4:8]), b[hdr:size]})
		b = b[size:]
	}
	return out
}

// be reads big-endian unsigned integers off the front of a slice; once it runs
// out, ok is false and every read gives 0.
type be struct {
	b  []byte
	ok bool
}

func (r *be) n(size int) uint64 {
	if !r.ok || size < 0 || size > 8 || len(r.b) < size {
		r.ok = false
		return 0
	}
	var v uint64
	for _, c := range r.b[:size] {
		v = v<<8 | uint64(c)
	}
	r.b = r.b[size:]
	return v
}

func heicExif(data []byte) []byte {
	var meta []byte
	for _, bx := range boxes(data) {
		if bx.typ == "meta" && len(bx.body) >= 4 {
			meta = bx.body[4:] // FullBox: version and flags
		}
	}
	var exifID uint64
	var found bool
	var iloc, idat []byte
	for _, bx := range boxes(meta) {
		switch bx.typ {
		case "iinf":
			exifID, found = exifItem(bx.body)
		case "iloc":
			iloc = bx.body
		case "idat":
			idat = bx.body
		}
	}
	if !found || iloc == nil {
		return nil
	}
	payload := itemData(iloc, exifID, data, idat)
	if len(payload) < 4 {
		return nil
	}
	skip := uint64(binary.BigEndian.Uint32(payload))
	if skip > uint64(len(payload)-4) {
		return nil
	}
	return payload[4+skip:]
}

// exifItem returns the ID of the first item whose type is "Exif".
func exifItem(iinf []byte) (uint64, bool) {
	r := &be{iinf, true}
	version := r.n(1)
	r.n(3)
	if version == 0 {
		r.n(2)
	} else {
		r.n(4)
	}
	if !r.ok {
		return 0, false
	}
	for _, bx := range boxes(r.b) {
		if bx.typ != "infe" {
			continue
		}
		e := &be{bx.body, true}
		v := e.n(1)
		e.n(3)
		if v < 2 {
			continue
		}
		var id uint64
		if v == 2 {
			id = e.n(2)
		} else {
			id = e.n(4)
		}
		e.n(2) // protection index
		if t := e.n(4); e.ok && t == 'E'<<24|'x'<<16|'i'<<8|'f' {
			return id, true
		}
	}
	return 0, false
}

// itemData returns the bytes of an item, from the file (construction method 0)
// or from the idat box (1). Anything else, or a range outside, gives nil.
func itemData(iloc []byte, want uint64, file, idat []byte) []byte {
	r := &be{iloc, true}
	version := r.n(1)
	r.n(3)
	sizes := r.n(2)
	offSize, lenSize, baseSize, idxSize := int(sizes>>12), int(sizes>>8&15), int(sizes>>4&15), int(sizes&15)
	if version < 2 {
		idxSize = 0
	}
	var count uint64
	if version < 2 {
		count = r.n(2)
	} else {
		count = r.n(4)
	}
	for i := uint64(0); i < count && r.ok; i++ {
		var id, method uint64
		if version < 2 {
			id = r.n(2)
		} else {
			id = r.n(4)
		}
		if version >= 1 {
			method = r.n(2) & 15
		}
		r.n(2) // data reference index
		base := r.n(baseSize)
		extents := r.n(2)
		var out []byte
		for j := uint64(0); j < extents && r.ok; j++ {
			r.n(idxSize)
			off, length := r.n(offSize), r.n(lenSize)
			if id != want || !r.ok {
				continue
			}
			src := file
			if method == 1 {
				src = idat
			} else if method != 0 {
				return nil
			}
			start := base + off
			if start < base || length > 1<<24 || start > uint64(len(src)) || length > uint64(len(src))-start {
				return nil
			}
			out = append(out, src[start:start+length]...)
		}
		if id == want {
			if !r.ok {
				return nil
			}
			return out
		}
	}
	return nil
}
