package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/frioux/photos/runner/internal/audit"
	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/mirror"
)

// cmdFacesAudit measures the library's faces and writes a report. It only reads: the Worker is asked for
// PullFaces, PullPeople and PullDifferent and nothing else, and its answers are kept in a mirror of its own, in a
// data directory that is not the one `run` uses, so the real runner's cache is never touched.
func cmdFacesAudit(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("faces-audit", flag.ContinueOnError)
	var src mirrorSource
	src.register(fs)
	jsonOut := fs.String("json", "", "also write the report as JSON here")
	top := fs.Int("top", 40, "rows of each ranked list")
	pairs := fs.Int("pairs", 2_000_000, "face pairs compared for each cosine distribution; more are sampled down to this")
	reps := fs.Int("representatives", 0, "also run the suggested pictures and cores of every person, timed, and print them for the n biggest people")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return fmt.Errorf("usage: runner faces-audit [-data dir] [-faces set] [-json out.json] [-top n]")
	}
	m, name, err := src.load(ctx)
	if err != nil {
		return err
	}
	r := audit.Run(audit.Input{Model: name, Faces: m.Faces(), People: m.People()}, audit.Options{Top: *top, Pairs: *pairs})
	r.WriteText(os.Stdout)
	if *reps > 0 {
		printRepresentatives(os.Stdout, m, *reps)
	}
	if *jsonOut != "" {
		f, err := os.Create(*jsonOut)
		if err != nil {
			return err
		}
		defer f.Close()
		return writeJSON(f, r)
	}
	return nil
}

// printRepresentatives times cluster.Typical over every person that is not hidden, and prints for the biggest n:
// the suggested faces with the year of each, and the core with the smallest cosine between two of its faces.
func printRepresentatives(w io.Writer, m *mirror.Mirror, n int) {
	assigned, _ := m.Snapshot()
	by := map[int64]*cluster.DatedPerson{}
	placed := map[int64][]bool{}
	for _, a := range assigned {
		if m.Hidden(a.Person) {
			continue
		}
		p := by[a.Person]
		if p == nil {
			p = &cluster.DatedPerson{Person: cluster.Person{ID: a.Person}}
			by[a.Person] = p
		}
		p.IDs, p.Vecs, p.Meta = append(p.IDs, a.ID), append(p.Vecs, a.Vec), append(p.Meta, a.Meta)
		placed[a.Person] = append(placed[a.Person], a.Confirmed)
	}
	people := make([]*cluster.DatedPerson, 0, len(by))
	for _, p := range by {
		people = append(people, p)
	}
	sort.Slice(people, func(i, j int) bool {
		if len(people[i].IDs) != len(people[j].IDs) {
			return len(people[i].IDs) > len(people[j].IDs)
		}
		return people[i].ID < people[j].ID
	})
	type result struct{ faces, core []int64 }
	out := make([]result, len(people))
	t0 := time.Now()
	var wg sync.WaitGroup
	var next atomic.Int64
	for k := 0; k < runtime.GOMAXPROCS(0); k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1)) - 1
				if i >= len(people) {
					return
				}
				out[i].faces, out[i].core = cluster.Typical(*people[i], placed[people[i].ID])
			}
		}()
	}
	wg.Wait()
	fmt.Fprintf(w, "\nRepresentatives: %d people in %s\n", len(people), time.Since(t0).Round(time.Millisecond))
	for i := 0; i < min(n, len(people)); i++ {
		p := people[i]
		at := map[int64]int{}
		for j, id := range p.IDs {
			at[id] = j
		}
		var years []string
		for _, id := range out[i].faces {
			if t := p.Meta[at[id]].Taken; t.IsZero() {
				years = append(years, "?")
			} else {
				years = append(years, fmt.Sprint(t.Year()))
			}
		}
		minCos := float32(1)
		for a, x := range out[i].core {
			for _, y := range out[i].core[:a] {
				minCos = min(minCos, dotOf(p.Vecs[at[x]], p.Vecs[at[y]]))
			}
		}
		fmt.Fprintf(w, "person %d (%d faces)\n  faces %v\n  years %v\n  core %v, lowest cosine inside it %.2f\n", p.ID, len(p.IDs), out[i].faces, years, out[i].core, minCos)
	}
}

func dotOf(a, b []float32) float32 {
	var s float32
	for i := range a {
		s += a[i] * b[i]
	}
	return s
}
