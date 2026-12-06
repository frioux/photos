package audit

import (
	"fmt"
	"io"
	"text/tabwriter"
	"time"
)

// WriteText prints the report as plain text.
func (r Report) WriteText(w io.Writer) {
	t := r.Totals
	fmt.Fprintf(w, "faces audit of model %s\n\n1. TOTALS\n", r.Model)
	fmt.Fprintf(w, "faces of this model: %d\n", t.Faces)
	fmt.Fprintf(w, "  assigned by a user: %d, automatically: %d, unassigned: %d, rejected by a user: %d\n", t.ByUser, t.Auto, t.Unassigned, t.Rejected)
	fmt.Fprintf(w, "people: %d (named %d, unnamed %d)\n", t.People, t.Named, t.Unnamed)
	fmt.Fprintf(w, "faces with a date: %d, with a trustworthy date: %d\n", t.WithDate, t.WithTrustedDate)
	fmt.Fprintf(w, "photos with faces: %d, with 2 or more faces: %d\n", t.Photos, t.PhotosWithTwo)

	fmt.Fprintf(w, "\n2. PEOPLE (top %d by faces; a person is an id; twice = photos with 2 or more of their faces)\n", len(r.People.Top))
	tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "PERSON\tNAMED\tFACES\tUSER\tAUTO\tEARLIEST\tLATEST\tTWICE")
	for _, p := range r.People.Top {
		fmt.Fprintf(tw, "%d\t%s\t%d\t%d\t%d\t%s\t%s\t%d\n", p.ID, yes(p.Named), p.Faces, p.User, p.Auto, day(p.Earliest), day(p.Latest), p.Twice)
	}
	tw.Flush()
	fmt.Fprintf(w, "people with twice >= 3: %d\n", r.People.TwiceAtLeast3)

	fmt.Fprintf(w, "\n3. PEOPLE WHO SHARE PHOTOS (top %d pairs)\n", len(r.Shared))
	tw = tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "PERSON A\tPERSON B\tPHOTOS")
	for _, s := range r.Shared {
		fmt.Fprintf(tw, "%d\t%d\t%d\n", s.A, s.B, s.Photos)
	}
	tw.Flush()

	c := r.Cosine
	fmt.Fprintf(w, "\n4. COSINE DISTRIBUTIONS (a share is of pairs at or above that cosine)\n")
	fmt.Fprintf(w, "\n4a. same photo: %d pairs, %d compared\n", c.SamePhoto.Pairs, c.SamePhoto.Sampled)
	tw = tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	distHeader(tw, "PAIRS")
	distRow(tw, "all", c.SamePhoto.All)
	distRow(tw, "same person", c.SamePhoto.SamePerson)
	distRow(tw, "different people", c.SamePhoto.DifferentPeople)
	distRow(tw, "some unassigned", c.SamePhoto.SomeUnassigned)
	tw.Flush()
	writeGap(w, "4b. same person, user-placed faces only", c.SamePersonUser)
	writeGap(w, "4c. different people, user-placed faces only", c.DifferentUser)
	writeGap(w, "4d. same person, any assignment", c.SamePersonAny)

	fmt.Fprintf(w, "\n5. MOST ALIKE PEOPLE AT THE SAME TIME (people with %d or more faces of trustworthy date; score = mean over the\n"+
		"smaller person's faces of the mean of the best 3 cosines to the other's; ALL against every face of the other,\n"+
		"NEAR against only those dated within 12 months of the face, over the faces that have any: WITH; ALL' is ALL over those faces)\n", r.Alike.MinDatedFaces)
	tw = tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "A\tB\tNAMED\tSMALLER\tSCORED\tALL\tNEAR\tWITH\tALL'\tSHARED PHOTOS")
	for _, a := range r.Alike.Pairs {
		fmt.Fprintf(tw, "%d\t%d\t%s/%s\t%d\t%d\t%.3f\t%.3f\t%d\t%.3f\t%d\n", a.A, a.B, yes(a.ANamed), yes(a.BNamed), a.Smaller, a.ScoredFaces, a.All, a.Near, a.WithCounterparts, a.AllSameFaces, a.SharedPhotos)
	}
	tw.Flush()
}

func writeGap(w io.Writer, title string, g ByGap) {
	fmt.Fprintf(w, "\n%s: %d pairs, %d compared\n", title, g.Pairs, g.Sampled)
	tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	distHeader(tw, "GAP")
	distRow(tw, "all", g.All)
	for _, b := range g.Buckets {
		distRow(tw, b.Gap, b.Dist)
	}
	tw.Flush()
}

func distHeader(tw io.Writer, first string) {
	fmt.Fprintf(tw, "%s\tN\tMEAN\tP5\tP25\tMEDIAN\tP75\tP95\tP99\tMAX", first)
	for _, t := range Thresholds {
		fmt.Fprintf(tw, "\t>=%.1f", t)
	}
	fmt.Fprintln(tw)
}

func distRow(tw io.Writer, name string, d Dist) {
	if d.N == 0 {
		fmt.Fprintf(tw, "%s\t0\n", name)
		return
	}
	fmt.Fprintf(tw, "%s\t%d\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f\t%.3f", name, d.N, d.Mean, d.P5, d.P25, d.Median, d.P75, d.P95, d.P99, d.Max)
	for _, s := range d.Share {
		fmt.Fprintf(tw, "\t%.1f%%", 100*s)
	}
	fmt.Fprintln(tw)
}

func yes(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

func day(t *time.Time) string {
	if t == nil {
		return "-"
	}
	return t.Format("2006-01-02")
}
