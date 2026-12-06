package main

import (
	"context"
	"fmt"
	"os"
	"text/tabwriter"

	"github.com/frioux/photos/runner/internal/models"
)

func cmdModels(ctx context.Context, args []string) error {
	var c common
	fs := newFlags("models", &c)
	pos, err := parse(fs, args)
	if err != nil {
		return err
	}
	st := c.store()
	action := "list"
	if len(pos) > 0 {
		action, pos = pos[0], pos[1:]
	}
	var sets []models.Set
	if len(pos) == 0 {
		sets = models.All()
	}
	for _, n := range pos {
		s, err := models.Lookup(n)
		if err != nil {
			return err
		}
		sets = append(sets, s)
	}
	switch action {
	case "list":
		tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "NAME\tKIND\tSIZE\tPRESENT\tLICENSE\tVERSION")
		for _, s := range sets {
			var size int64
			for _, f := range s.Files {
				size += f.Size
			}
			fmt.Fprintf(tw, "%s\t%s\t%.0f MB\t%v\t%s\t%s\n", s.Name, s.Kind, float64(size)/1e6, st.Present(s), s.License, s.Version)
		}
		fmt.Fprintf(tw, "\ndata dir: %s\n", st.Dir)
		return tw.Flush()
	case "download":
		if len(pos) == 0 {
			return fmt.Errorf("name the sets to download (see `runner models`), e.g. buffalo_l siglip2_base")
		}
		for _, s := range sets {
			if err := st.Ensure(ctx, s); err != nil {
				return err
			}
			fmt.Printf("%s: ok\n", s.Name)
		}
		return nil
	case "verify":
		bad := 0
		for _, s := range sets {
			if !st.Present(s) {
				fmt.Printf("%s: not downloaded\n", s.Name)
				continue
			}
			if err := st.Verify(s); err != nil {
				fmt.Printf("%s: FAILED: %v\n", s.Name, err)
				bad++
				continue
			}
			fmt.Printf("%s: ok\n", s.Name)
		}
		if bad > 0 {
			return fmt.Errorf("%d set(s) failed verification", bad)
		}
		return nil
	}
	return fmt.Errorf("unknown models action %q (list, download, verify)", action)
}
