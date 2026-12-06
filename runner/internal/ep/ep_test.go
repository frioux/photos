package ep

import (
	"reflect"
	"testing"
)

func TestPreference(t *testing.T) {
	cases := []struct {
		goos     string
		role     Role
		override string
		want     []string
	}{
		{"darwin", Face, "", []string{CoreML, CPU}},
		{"darwin", Embed, "", []string{CPU}},
		{"linux", Face, "", []string{CUDA, CPU}},
		{"linux", Embed, "", []string{CUDA, CPU}},
		{"windows", Face, "", []string{CPU}},
		{"darwin", Face, "cpu", []string{CPU}},
		{"linux", Embed, "coreml", []string{CoreML, CPU}},
	}
	for _, c := range cases {
		if got := Preference(c.goos, c.role, c.override); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%v: got %v want %v", c, got, c.want)
		}
	}
}
