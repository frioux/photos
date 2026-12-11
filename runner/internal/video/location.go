package video

import (
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Location is where a video says it was recorded, in decimal degrees (south and west are negative).
type Location struct{ Lat, Lon float64 }

// iso6709 is the string form of ISO 6709 that cameras write: a signed latitude and longitude, an optional signed
// altitude and CRS, and a closing slash. Each coordinate is degrees (DD.dd, DDD.dd), degrees and minutes (DDMM.m,
// DDDMM.m) or degrees, minutes and seconds (DDMMSS.s, DDDMMSS.s); the fraction belongs to the last part given.
var iso6709 = regexp.MustCompile(`^([+-])(\d+)(\.\d+)?([+-])(\d+)(\.\d+)?(?:[+-]\d+(?:\.\d+)?)?(?:CRS\w*)?/?$`)

// parseISO6709 reads a location tag (Android and MP4 `location`, `location-eng`, Apple
// `com.apple.quicktime.location.ISO6709`). It refuses a malformed string, a position out of range, and 0,0, which is
// what a camera without a fix writes and is unknown everywhere in this codebase.
func parseISO6709(s string) (Location, bool) {
	m := iso6709.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return Location{}, false
	}
	// Android writes the degrees without padding (+7.5000-1.0000), so a short integer part is degrees.
	lat, n1, ok1 := coordinate(m[1], m[2], m[3], map[int]int{1: 1, 2: 1, 4: 2, 6: 3})
	lon, n2, ok2 := coordinate(m[4], m[5], m[6], map[int]int{1: 1, 2: 1, 3: 1, 5: 2, 7: 3})
	// Both coordinates are in the same form.
	if !ok1 || !ok2 || n1 != n2 || math.Abs(lat) > 90 || math.Abs(lon) > 180 || lat == 0 && lon == 0 {
		return Location{}, false
	}
	return Location{lat, lon}, true
}

// coordinate converts one signed coordinate. parts maps the length of the integer part to how many components (degrees,
// then minutes, then seconds) it holds; the last two digits of each component after the degrees are minutes or seconds.
func coordinate(sign, whole, frac string, parts map[int]int) (float64, int, bool) {
	n, ok := parts[len(whole)]
	if !ok {
		return 0, 0, false
	}
	// The degrees are whatever is left of the two-digit components; minutes and seconds are under 60.
	deg := whole[:len(whole)-2*(n-1)]
	var min, sec float64
	if n >= 2 {
		min, _ = strconv.ParseFloat(whole[len(deg):len(deg)+2], 64)
	}
	if n == 3 {
		sec, _ = strconv.ParseFloat(whole[len(deg)+2:], 64)
	}
	if frac != "" {
		f, _ := strconv.ParseFloat(frac, 64)
		switch n {
		case 1:
			deg += frac
		case 2:
			min += f
		default:
			sec += f
		}
	}
	d, err := strconv.ParseFloat(deg, 64)
	if err != nil || min >= 60 || sec >= 60 {
		return 0, 0, false
	}
	v := d + min/60 + sec/3600
	if sign == "-" {
		v = -v
	}
	return v, n, true
}

// location is the first position the tags give, the Apple tag before the others.
func location(tags []map[string]string) *Location {
	for _, key := range []string{"com.apple.quicktime.location.iso6709", "location", "location-eng"} {
		for _, m := range tags {
			for k, v := range m {
				if strings.EqualFold(k, key) {
					if l, ok := parseISO6709(v); ok {
						return &l
					}
				}
			}
		}
	}
	return nil
}
