package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/frioux/photos/runner/internal/audit"
	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/mirror"
	"github.com/frioux/photos/runner/internal/models"
)

// cmdFacesAudit measures the library's faces and writes a report. It only reads: the Worker is asked for
// PullFaces, PullPeople and PullDifferent and nothing else, and its answers are kept in a mirror of its own, in a
// data directory that is not the one `run` uses, so the real runner's cache is never touched.
func cmdFacesAudit(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("faces-audit", flag.ContinueOnError)
	cloudURL := fs.String("cloud", "", "the Worker's base URL ($PHOTOS_CLOUD)")
	dataDir := fs.String("data", filepath.Join(models.DefaultDir(), "audit"), "where this command keeps its mirror of the faces (not the directory `run` uses)")
	faceSet := fs.String("faces", "buffalo_l", "face model set whose faces are audited ("+fmt.Sprint(faces.Names())+")")
	model := fs.String("model", "", "the model as name@version, if not the current version of -faces")
	jsonOut := fs.String("json", "", "also write the report as JSON here")
	top := fs.Int("top", 40, "rows of each ranked list")
	pairs := fs.Int("pairs", 2_000_000, "face pairs compared for each cosine distribution; more are sampled down to this")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return fmt.Errorf("usage: runner faces-audit [-data dir] [-faces set] [-json out.json] [-top n]")
	}
	// The model's name and version are all that selects faces: nothing is loaded, so no ONNX Runtime is needed.
	name := *model
	if name == "" {
		set, err := models.Lookup(*faceSet)
		if err != nil {
			return err
		}
		name = set.Name + "@" + set.Version
	}
	loadEnvFile()
	base, token := *cloudURL, os.Getenv("PHOTOS_RUNNER_TOKEN")
	if base == "" {
		base = os.Getenv("PHOTOS_CLOUD")
	}
	if base == "" || token == "" {
		return fmt.Errorf("set PHOTOS_CLOUD and PHOTOS_RUNNER_TOKEN (or put them in ~/.config/photos/env)")
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	client, err := cloud.New(base, token, cloud.Options{}, log)
	if err != nil {
		return err
	}
	m, note := mirror.Open(filepath.Join(*dataDir, "faces-mirror.bin"), name)
	if note != "" {
		log.Warn(note)
	}
	t0 := time.Now()
	before := m.Len()
	err = m.Sync(ctx, func(ctx context.Context, since string, limit int, emb bool) (mirror.Page, error) {
		var p mirror.Page
		err := client.Call(ctx, "PullFaces", map[string]any{"since": since, "limit": limit, "embeddings": emb}, &p)
		return p, err
	})
	if err == nil {
		err = m.SyncPeople(ctx, func(ctx context.Context, since string, limit int) (mirror.PeoplePage, error) {
			var p mirror.PeoplePage
			err := client.Call(ctx, "PullPeople", map[string]any{"since": since, "limit": limit}, &p)
			return p, err
		})
	}
	if err == nil {
		err = m.SyncDifferent(ctx, func(ctx context.Context, since string, limit int) (mirror.DifferentPage, error) {
			var p mirror.DifferentPage
			err := client.Call(ctx, "PullDifferent", map[string]any{"since": since, "limit": limit}, &p)
			return p, err
		})
	}
	if err != nil {
		return err
	}
	if err := m.Save(); err != nil {
		return err
	}
	log.Info("mirror synced", "faces", m.Len(), "was", before, "other_models", m.Foreign(), "seconds", int(time.Since(t0).Seconds()))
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
