package main

import (
	"context"
	"flag"
	"fmt"
	"os"

	"github.com/frioux/photos/runner/internal/audit"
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
