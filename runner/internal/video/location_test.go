package video

import (
	"math"
	"testing"
)

func TestParseISO6709(t *testing.T) {
	near := func(a, b float64) bool { return math.Abs(a-b) < 1e-6 }
	for _, c := range []struct {
		in       string
		lat, lon float64
	}{
		{"+37.3349-122.0090/", 37.3349, -122.0090},
		{"+37.3349-122.0090+012.000/", 37.3349, -122.0090},
		{"+37.3349-122.0090+012.000CRSWGS_84/", 37.3349, -122.0090},
		{" -33.8688+151.2093/\n", -33.8688, 151.2093},
		{"+7.5000-1.2500/", 7.5, -1.25},           // Android does not pad the degrees
		{"+37.3349-122.0090", 37.3349, -122.0090}, // no closing slash
		{"+3720.094-12200.540/", 37 + 20.094/60, -(122 + 0.540/60)},
		{"-0030.0+00015.5/", -0.5, 0 + 15.5/60},
		{"+373720.5-1220030.25+12/", 37 + 37.0/60 + 20.5/3600, -(122 + 0 + 30.25/3600)},
		{"+90.0000+180.0000/", 90, 180},
		{"-90-180/", -90, -180},
		{"+00.0000+10.0000/", 0, 10},
	} {
		got, ok := parseISO6709(c.in)
		if !ok || !near(got.Lat, c.lat) || !near(got.Lon, c.lon) {
			t.Errorf("%q: %v %v, want %v %v", c.in, got, ok, c.lat, c.lon)
		}
	}
	for _, in := range []string{
		"", "/", "37.3349,-122.0090", "+37.3349/", "+37.3349-122.0090x/", "+91.0000+10.0000/", "+10.0000+181.0000/",
		"+0.0000+0.0000/", "+00.0000-000.0000/", "+3760.0-12200.0/", "+3720.0-12261.0/", "+373761-1220000/", "+37.3349-122.0090-/",
		"+123-122.0/", "+37.3349-1220.5/", "+3720.0-122.0/ ", "+++", "+NaN-1/",
	} {
		if got, ok := parseISO6709(in); ok {
			t.Errorf("%q should be refused, got %v", in, got)
		}
	}
}

func TestLocationPrefersAppleThenOthersAndSkipsGarbage(t *testing.T) {
	tags := []map[string]string{
		{"location": "garbage", "Location-ENG": "+1.0000+2.0000/"},
		{"com.apple.quicktime.location.ISO6709": "+37.3349-122.0090+012.000/", "location": "+5.0000+6.0000/"},
	}
	if l := location(tags); l == nil || l.Lat != 37.3349 || l.Lon != -122.0090 {
		t.Errorf("apple first: %v", l)
	}
	if l := location(tags[:1]); l == nil || l.Lat != 1 || l.Lon != 2 {
		t.Errorf("location-eng: %v", l)
	}
	if l := location([]map[string]string{{"location": "+0.0000+0.0000/"}, nil, {"title": "x"}}); l != nil {
		t.Errorf("0,0 is unknown: %v", l)
	}
}
