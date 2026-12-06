package sim

import (
	"fmt"
	"io"
	"strings"
	"time"
)

// Report is what a simulation writes: the setup, the library as it is now, and one result per set of parameters.
type Report struct {
	Dissolve        string  `json:"dissolve"`
	Holdout         float64 `json:"holdout"`
	Faces           int     `json:"faces"`
	DatedFaces      int     `json:"faces_with_a_trusted_date"`
	DissolvedPeople []int64 `json:"dissolved_people"`
	DissolvedFaces  int     `json:"dissolved_faces"`
	MultiFacePhotos int     `json:"photos_with_two_or_more_faces"`
	HeldOutPhotos   int     `json:"held_out_photos"`
	// Baseline is the library as it is now, measured at each DupSim the runs use; BaselineTwice is the number of
	// photos in which some person has two or more faces now.
	Baseline      []Violations `json:"baseline_violations"`
	BaselineTwice int          `json:"baseline_photos_with_a_person_twice"`
	Runs          []Result     `json:"runs"`
}

// NewReport gathers the runs' results with the baseline of the world.
func (w *World) NewReport(runs []Result) Report {
	r := Report{Dissolve: w.Dissolve, Holdout: w.Holdout, Faces: len(w.faces), DissolvedPeople: w.DissolvedPeople,
		DissolvedFaces: w.DissolvedFaces, MultiFacePhotos: w.MultiFacePhotos, HeldOutPhotos: w.HeldOutPhotos, Runs: runs}
	for _, f := range w.faces {
		if f.DateTrusted() {
			r.DatedFaces++
		}
	}
	seen := map[float32]bool{}
	for _, x := range runs {
		if !seen[x.Params.DupSim] {
			seen[x.Params.DupSim] = true
			v, t := w.Baseline(x.Params.DupSim)
			r.Baseline, r.BaselineTwice = append(r.Baseline, v), t
		}
	}
	return r
}

func onOff(b bool) string {
	if b {
		return "on"
	}
	return "off"
}

func days(d time.Duration) int { return int(d / (24 * time.Hour)) }

// Label is a short description of the parameters that differ between runs of a grid.
func (p Params) Label() string {
	return fmt.Sprintf("same-photo %s dup %.2f window %dd undated-%s k %d minsim %.2f assign %d/%.2f merge %.2f maxshared %d/%.2f cohesion %.2f margin %.2f",
		onOff(p.SamePhoto), p.DupSim, days(p.Window), map[bool]string{true: "out", false: "in"}[p.NoUndated], p.K, p.MinSim, p.AssignK, p.AssignMinSim, p.Merge,
		p.MaxShared, p.MaxSharedFrac, p.Cohesion, p.Margin)
}

func cover(g Groups, share string) string {
	if n := g.Cover[share]; n > 0 {
		return fmt.Sprint(n)
	}
	return "-"
}

// WriteSummary writes one row per run.
func (r Report) WriteSummary(w io.Writer) {
	fmt.Fprintf(w, "%-4s %-6s %-6s %-6s %-6s %-6s %-6s %-6s %7s %9s %8s %8s %9s %9s %8s %6s\n", "run", "photo", "dup", "win-d", "minsim", "k", "merge", "shared", "groups", "to90%", "unassgn", "violate", "rate", "twice", "merges", "secs")
	for i, x := range r.Runs {
		p := x.Params
		shared := "-"
		if p.MaxShared >= 0 || p.MaxSharedFrac >= 0 {
			shared = fmt.Sprintf("%d/%.2f", p.MaxShared, p.MaxSharedFrac)
		}
		fmt.Fprintf(w, "%-4d %-6s %-6.2f %-6d %-6.2f %-6d %-6.2f %-6s %7d %9s %7.1f%% %8d %8.3f%% %9d %8d %6.0f\n", i+1, onOff(p.SamePhoto), p.DupSim, days(p.Window), p.MinSim, p.K, p.Merge, shared,
			x.Groups.NewGroups, cover(x.Groups, "90"), 100*x.Groups.UnassignedFr, x.Violations.Violating, 100*x.Violations.Rate, x.TwicePhotos, x.MergeCount, x.Seconds)
	}
}

// WriteText writes the whole report.
func (r Report) WriteText(w io.Writer, detail int) {
	fmt.Fprintf(w, "faces-sim: %d faces (%d with a trusted date), %d photos with two or more faces, %d of them held out (%.0f%%)\n", r.Faces, r.DatedFaces, r.MultiFacePhotos, r.HeldOutPhotos, 100*r.Holdout)
	fmt.Fprintf(w, "dissolved %q: %d people, %d automatically assigned faces made unassigned\n", r.Dissolve, len(r.DissolvedPeople), r.DissolvedFaces)
	fmt.Fprintf(w, "the library as it is now: %d photos have a person twice\n", r.BaselineTwice)
	for _, b := range r.Baseline {
		fmt.Fprintf(w, "  held-out violations at dupsim %.2f: %d of %d pairs both assigned (%.3f%%); with a dissolved face: %d of %d (%.3f%%)\n", b.DupSim, b.Violating, b.Pairs, 100*b.Rate, b.DisViolate, b.DisPairs, 100*b.DisRate)
	}
	fmt.Fprintln(w, "\nsummary (groups: new groups holding dissolved faces; to90%: destinations, largest first, holding 90% of the dissolved faces, - when unassigned faces keep it from being reached; violate: held-out pairs under dupsim in one person or group)")
	r.WriteSummary(w)
	for i, x := range r.Runs {
		fmt.Fprintf(w, "\n=== run %d: %s (%d rounds, %.0fs)\n", i+1, x.Params.Label(), x.Rounds, x.Seconds)
		g := x.Groups
		fmt.Fprintf(w, "dissolved faces %d: into an existing person %d, into a new group %d, unassigned %d (%.1f%%)\n", g.Dissolved, g.ToExisting, g.ToNewGroup, g.Unassigned, 100*g.UnassignedFr)
		fmt.Fprintf(w, "new groups %d (sizes min %d median %d p90 %d max %d); destinations %d; to cover 50/80/90/95%% of dissolved faces: %s/%s/%s/%s\n",
			g.NewGroups, g.GroupSizes.Min, g.GroupSizes.Median, g.GroupSizes.P90, g.GroupSizes.Max, g.Destinations, cover(g, "50"), cover(g, "80"), cover(g, "90"), cover(g, "95"))
		for _, d := range g.TopPersons {
			fmt.Fprintf(w, "  existing %-14s received %6d (now %d faces%s)\n", d.Label, d.Faces, d.Total, span(d))
		}
		v := x.Violations
		fmt.Fprintf(w, "held-out violations at dupsim %.2f: %d of %d pairs (%.3f%%); with a dissolved face: %d of %d (%.3f%%); photos with a person twice: %d (now: %d)\n",
			v.DupSim, v.Violating, v.Pairs, 100*v.Rate, v.DisViolate, v.DisPairs, 100*v.DisRate, x.TwicePhotos, r.BaselineTwice)
		fmt.Fprintf(w, "merges applied: %d\n", x.MergeCount)
		for _, m := range x.LowestMerge {
			s := m.Score
			fmt.Fprintf(w, "  round %d %s (%d) into %s (%d): score %.3f (from %.3f/%.3f, faces %d/%d, left out %d/%d), shared photos %d of %d/%d, cohesion %.2f/%.2f\n",
				m.Round, m.From, m.FromSize, m.Into, m.IntoSize, s.Score, s.FromA, s.FromB, s.UsedA, s.UsedB, s.LeftA, s.LeftB, s.Shared, s.PhotosA, s.PhotosB, s.CohesionA, s.CohesionB)
		}
		fmt.Fprintf(w, "where the faces of each dissolved person went (largest %d people):\n", detail)
		for k, o := range x.Outcomes {
			if k == detail {
				break
			}
			fmt.Fprintf(w, "  person %d: %d faces, %d unassigned\n", o.Person, o.Faces, o.Unassigned)
			for _, d := range o.Destinations {
				fmt.Fprintf(w, "      %-16s %6d  (destination has %d faces%s)\n", d.Label, d.Faces, d.Total, span(d))
			}
		}
	}
	fmt.Fprintln(w, strings.Repeat("-", 3))
}

func span(d Dest) string {
	if d.Dated == 0 {
		return ", none dated"
	}
	return fmt.Sprintf(", %d dated %s..%s", d.Dated, d.Oldest, d.Newest)
}
