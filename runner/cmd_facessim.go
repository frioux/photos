package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/frioux/photos/runner/internal/cluster"
	"github.com/frioux/photos/runner/internal/runloop"
	"github.com/frioux/photos/runner/internal/sim"
)

// cmdFacesSim replays the same-photo and same-time rules (cluster.ClusterConstrained, MatchConstrained,
// MergeScores) on the mirror of the library, in memory, and reports what they would have done. It only reads: with
// -offline it makes no call at all, otherwise only the three Pulls that faces-audit makes. Nothing is written
// to the Worker. `run` uses the same rules and defaults.
func cmdFacesSim(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("faces-sim", flag.ContinueOnError)
	var src mirrorSource
	src.register(fs)
	dissolve := fs.String("dissolve", "twice>=3", "people whose automatic faces are made unassigned: all, twice>=N (N photos with the person twice) or ids a,b,c")
	holdout := fs.Float64("holdout", 0.5, "share of photos with two or more faces hidden from the same-photo rules and used only to score")
	jsonOut := fs.String("json", "", "also write the report as JSON here")
	detail := fs.Int("detail", 15, "dissolved people whose destinations are listed for each run")
	window := fs.String("window", dayList(cluster.DefaultWindow), "days within which faces are compared, 0 for off (comma-separated list: one run per value)")
	samePhoto := fs.String("samephoto", "on", "same-photo rule: on, off (list)")
	dupSim := fs.String("dupsim", num(cluster.DefaultDupSim), "cosine from which two faces of a photo are one face (list)")
	undated := fs.String("undated", "keep", "undated faces: keep (within every window) or skip (take no part where a date matters) (list)")
	minSim := fs.String("minsim", num(cluster.DefaultClusterMinSim), "smallest cosine of a clustering link (list)")
	k := fs.String("k", num(cluster.DefaultClusterK), "clustering neighbours (list)")
	mutual := fs.String("mutual", "on", "clustering link needs both faces to be neighbours: on, off (list)")
	minSize := fs.Int("minsize", 5, "smallest new group")
	assignK := fs.String("assign-k", "5", "neighbours that must agree on a person (list)")
	assignMin := fs.String("assign-minsim", "0.5", "cosine the nearest neighbour must reach to assign (list)")
	merge := fs.String("merge", num(runloop.DefaultMergeThreshold), "merge score threshold, 0 for no merging (list)")
	maxShared := fs.String("maxshared", num(cluster.DefaultMergeMaxShared), "most photos two merged people may share, -1 for no limit (list)")
	sharedFrac := fs.String("sharedfrac", num(cluster.DefaultMergeSharedFrac), "most shared photos as a share of the smaller side's photos, -1 for no limit (list)")
	minFaces := fs.Int("minfaces", cluster.DefaultMergeMinFaces, "faces that must take part on each side of a merge")
	cohesion := fs.String("cohesion", "0", "merge score must be this share of the higher cohesion, 0 for off (list)")
	margin := fs.Float64("margin", cluster.DefaultMergeMargin, "an unplaced person's next best merge must score this much less")
	rounds := fs.Int("rounds", 4, "most rounds of assign, cluster and merge")
	seeds := fs.Bool("seeds", false, "the run loop's seed rule: each dissolved named person keeps one face, and clustering gives it the unassigned faces of its cluster")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return fmt.Errorf("usage: runner faces-sim [-data dir] [-offline] [-dissolve spec] [-holdout f] [-window days,...] [-samephoto on,off] [-dupsim x,...] ...")
	}
	var lists struct {
		window, minSim, k, assignK, assignMin, merge, maxShared, sharedFrac, cohesion, dupSim []float64
		samePhoto, undated, mutual                                                            []bool
	}
	var err error
	parse := func(name, s string, dst *[]float64) {
		if err == nil {
			*dst, err = floatList(name, s)
		}
	}
	flagList := func(name, s, yes, no string, dst *[]bool) {
		if err == nil {
			*dst, err = boolList(name, s, yes, no)
		}
	}
	parse("window", *window, &lists.window)
	parse("minsim", *minSim, &lists.minSim)
	parse("k", *k, &lists.k)
	parse("assign-k", *assignK, &lists.assignK)
	parse("assign-minsim", *assignMin, &lists.assignMin)
	parse("merge", *merge, &lists.merge)
	parse("maxshared", *maxShared, &lists.maxShared)
	parse("sharedfrac", *sharedFrac, &lists.sharedFrac)
	parse("cohesion", *cohesion, &lists.cohesion)
	parse("dupsim", *dupSim, &lists.dupSim)
	flagList("samephoto", *samePhoto, "on", "off", &lists.samePhoto)
	flagList("undated", *undated, "skip", "keep", &lists.undated)
	flagList("mutual", *mutual, "on", "off", &lists.mutual)
	if err != nil {
		return err
	}

	m, _, err := src.load(ctx)
	if err != nil {
		return err
	}
	w, err := sim.NewWorld(sim.Input{Faces: m.Faces(), People: m.People()}, *dissolve, *holdout)
	if err != nil {
		return err
	}
	// The grid: every combination, each distinct set of parameters once (with the same-photo rule off, DupSim only
	// sets the cosine violations are counted at, so just the first is run).
	var grid []sim.Params
	seen := map[sim.Params]bool{}
	for _, sp := range lists.samePhoto {
		for _, dup := range lists.dupSim {
			for _, win := range lists.window {
				for _, nu := range lists.undated {
					for _, ms := range lists.minSim {
						for _, kk := range lists.k {
							for _, mu := range lists.mutual {
								for _, ak := range lists.assignK {
									for _, am := range lists.assignMin {
										for _, mg := range lists.merge {
											for _, xs := range lists.maxShared {
												for _, xf := range lists.sharedFrac {
													for _, co := range lists.cohesion {
														p := sim.Params{SamePhoto: sp, DupSim: float32(dup), Window: time.Duration(win * float64(24*time.Hour)), NoUndated: nu,
															K: int(kk), MinSim: float32(ms), Either: !mu, MinSize: *minSize, AssignK: int(ak), AssignMinSim: float32(am),
															Merge: float32(mg), MaxShared: int(xs), MaxSharedFrac: float32(xf), MinFaces: *minFaces, Cohesion: float32(co),
															Margin: float32(*margin), Rounds: *rounds, Seeds: *seeds}
														if !sp {
															p.DupSim = float32(lists.dupSim[0])
														}
														if !seen[p] {
															seen[p] = true
															grid = append(grid, p)
														}
													}
												}
											}
										}
									}
								}
							}
						}
					}
				}
			}
		}
	}
	fmt.Fprintf(os.Stderr, "faces-sim: %d faces, dissolving %d people (%d faces), %d runs\n", len(m.Faces()), len(w.DissolvedPeople), w.DissolvedFaces, len(grid))
	stop := func() bool { return ctx.Err() != nil }
	cache := &sim.Cache{}
	var runs []sim.Result
	for i, p := range grid {
		r := w.Run(p, cache, stop)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		fmt.Fprintf(os.Stderr, "run %d/%d done in %.0fs: %s\n", i+1, len(grid), r.Seconds, p.Label())
		runs = append(runs, r)
	}
	report := w.NewReport(runs)
	report.WriteText(os.Stdout, *detail)
	if *jsonOut != "" {
		f, err := os.Create(*jsonOut)
		if err != nil {
			return err
		}
		defer f.Close()
		return writeJSON(f, report)
	}
	return nil
}

// num and dayList spell a default as a flag's text.
func num[T float32 | float64 | int](v T) string { return strconv.FormatFloat(float64(v), 'g', -1, 32) }

func dayList(d time.Duration) string { return num(d.Hours() / 24) }

func floatList(name, s string) ([]float64, error) {
	var out []float64
	for _, p := range splitList(s) {
		v, err := strconv.ParseFloat(p, 64)
		if err != nil {
			return nil, fmt.Errorf("-%s: %q is not a number", name, p)
		}
		out = append(out, v)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("-%s: no value", name)
	}
	return out, nil
}

func boolList(name, s, yes, no string) ([]bool, error) {
	var out []bool
	for _, p := range splitList(s) {
		switch strings.ToLower(p) {
		case yes:
			out = append(out, true)
		case no:
			out = append(out, false)
		default:
			return nil, fmt.Errorf("-%s: %q is not %s or %s", name, p, yes, no)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("-%s: no value", name)
	}
	return out, nil
}
