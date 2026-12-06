package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/frioux/photos/runner/internal/cloud"
	"github.com/frioux/photos/runner/internal/faces"
	"github.com/frioux/photos/runner/internal/mirror"
	"github.com/frioux/photos/runner/internal/models"
)

// mirrorSource is the flags of the read-only commands that work on a mirror of the library's faces.
type mirrorSource struct {
	cloudURL, dataDir, faceSet, model string
	offline                           bool
}

func (s *mirrorSource) register(fs *flag.FlagSet) {
	fs.StringVar(&s.cloudURL, "cloud", "", "the Worker's base URL ($PHOTOS_CLOUD)")
	fs.StringVar(&s.dataDir, "data", filepath.Join(models.DefaultDir(), "audit"), "where these commands keep their mirror of the faces (not the directory `run` uses)")
	fs.StringVar(&s.faceSet, "faces", "buffalo_l", "face model set whose faces are read ("+fmt.Sprint(faces.Names())+")")
	fs.StringVar(&s.model, "model", "", "the model as name@version, if not the current version of -faces")
	fs.BoolVar(&s.offline, "offline", false, "use the cached mirror as it is: no call to the Worker, no credentials needed")
}

// load opens the mirror and, unless offline, brings it up to date with PullFaces, PullPeople and PullDifferent,
// which are all it asks of the Worker. It returns the mirror and the model's name@version.
func (s *mirrorSource) load(ctx context.Context) (*mirror.Mirror, string, error) {
	// The model's name and version are all that selects faces: nothing is loaded, so no ONNX Runtime is needed.
	name := s.model
	if name == "" {
		set, err := models.Lookup(s.faceSet)
		if err != nil {
			return nil, "", err
		}
		name = set.Name + "@" + set.Version
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	m, note := mirror.Open(filepath.Join(s.dataDir, "faces-mirror.bin"), name)
	if note != "" {
		log.Warn(note)
	}
	if s.offline {
		if m.Len() == 0 {
			return nil, "", fmt.Errorf("-offline, but there is no cached mirror of %s in %s", name, s.dataDir)
		}
		log.Info("mirror read offline", "faces", m.Len(), "other_models", m.Foreign())
		return m, name, nil
	}
	loadEnvFile()
	base, token := s.cloudURL, os.Getenv("PHOTOS_RUNNER_TOKEN")
	if base == "" {
		base = os.Getenv("PHOTOS_CLOUD")
	}
	if base == "" || token == "" {
		return nil, "", fmt.Errorf("set PHOTOS_CLOUD and PHOTOS_RUNNER_TOKEN (or put them in ~/.config/photos/env), or use -offline")
	}
	client, err := cloud.New(base, token, cloud.Options{}, log)
	if err != nil {
		return nil, "", err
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
		return nil, "", err
	}
	if err := m.Save(); err != nil {
		return nil, "", err
	}
	log.Info("mirror synced", "faces", m.Len(), "was", before, "other_models", m.Foreign(), "seconds", int(time.Since(t0).Seconds()))
	return m, name, nil
}
