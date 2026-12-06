// Package models is the registry of named model sets, with pinned download
// URLs, sizes and checksums, and the code that fetches and verifies them.
package models

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// File is one downloadable file of a set.
type File struct {
	Name   string // file name inside the set's directory
	URL    string // pinned to a commit
	Size   int64
	SHA256 string
}

// Set is a named group of files that make up one model.
type Set struct {
	Name    string
	Kind    string // "faces", "siglip" or "caption"
	Version string // recorded with every result
	License string
	Files   []File
}

const (
	hfBuffalo   = "https://huggingface.co/immich-app/buffalo_l/resolve/d09715916a0778919a770c343533641e250b8699/"
	hfAntelope  = "https://huggingface.co/immich-app/antelopev2/resolve/51ca7e153bccebdbae224779e23c9c243e2fec85/"
	hfAura      = "https://huggingface.co/fal/AuraFace-v1/resolve/af6d057c9b0ec4071d4c49c80e3539258798b609/"
	hfAda       = "https://huggingface.co/ludovitkramar/adaface-ir101-onnx/resolve/d3c2fd03a58b73e061534a668de3e6e5c631c976/"
	hfSiglip    = "https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/resolve/ba1f3b0843f24bc5417d38e19c37b287d719b2f4/"
	hfGemma     = "https://huggingface.co/google/gemma-4-12B-it-qat-q4_0-gguf/resolve/main/"
	scrfdSHA    = "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91"
	scrfdSize   = 16923827
	detectorOut = "det_10g.onnx"
)

var registry = []Set{
	{
		Name: "buffalo_l", Kind: "faces", Version: "insightface-buffalo_l/det_10g+w600k_r50", License: "InsightFace weights: non-commercial research only",
		Files: []File{
			{detectorOut, hfBuffalo + "detection/model.onnx", scrfdSize, scrfdSHA},
			{"w600k_r50.onnx", hfBuffalo + "recognition/model.onnx", 174383860, "4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43"},
		},
	},
	{
		Name: "antelopev2", Kind: "faces", Version: "insightface-antelopev2/det_10g+glintr100", License: "InsightFace weights: non-commercial research only",
		Files: []File{
			{detectorOut, hfAntelope + "detection/model.onnx", scrfdSize, scrfdSHA},
			{"glintr100.onnx", hfAntelope + "recognition/model.onnx", 260665334, "4ab1d6435d639628a6f3e5008dd4f929edf4c4124b1a7169e1048f9fef534cdf"},
		},
	},
	{
		Name: "auraface", Kind: "faces", Version: "fal-AuraFace-v1/det_10g+glintr100", License: "Apache-2.0",
		Files: []File{
			{detectorOut, hfAura + "scrfd_10g_bnkps.onnx", scrfdSize, scrfdSHA},
			{"glintr100.onnx", hfAura + "glintr100.onnx", 260694151, "a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60"},
		},
	},
	{
		Name: "adaface_ir101", Kind: "faces", Version: "adaface-ir101-webface12m/det_10g+ir101", License: "AdaFace code MIT; weights trained on WebFace12M (research use)",
		Files: []File{
			{detectorOut, hfAura + "scrfd_10g_bnkps.onnx", scrfdSize, scrfdSHA},
			{"adaface_ir101.onnx", hfAda + "adaface_ir101.onnx", 156795, "a508e75a2d21ef93df6487aa3fec33a966953412434ac60eaf2d4ec516bba5e6"},
			{"adaface_ir101.onnx.data", hfAda + "adaface_ir101.onnx.data", 260636672, "3da78e4281540922827f4b5c3e7c07f4c0ec6964cdcbce034de2a59acf1ad73e"},
		},
	},
	{
		Name: "siglip2_base", Kind: "siglip", Version: "google-siglip2-base-patch16-224/onnx-community", License: "Apache-2.0",
		Files: []File{
			{"vision_model.onnx", hfSiglip + "onnx/vision_model.onnx", 371807752, "c0573e3f4140c3a7c4e9cc5912bd6b26a033b46a6a8e8af26cbea262b163bcad"},
			{"text_model.onnx", hfSiglip + "onnx/text_model.onnx", 1129469657, "baf12d941beabafafb14f7b4adb38dc15be18681b964a84410ec53d9d65e6293"},
			{"tokenizer.model", hfSiglip + "tokenizer.model", 4241003, "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2"},
		},
	},
	{
		Name: "gemma4_12b", Kind: "caption", Version: "gemma-4-12b-it-qat-q4_0", License: "Gemma terms of use",
		Files: []File{
			{"gemma-4-12b-it-qat-q4_0.gguf", hfGemma + "gemma-4-12b-it-qat-q4_0.gguf", 6975879296, "93567e57a8fe10b23569b9d9ec38cd005deedf71e29477c421a4b83f418a538b"},
			{"mmproj-gemma-4-12b-it-qat-q4_0.gguf", hfGemma + "mmproj-gemma-4-12b-it-qat-q4_0.gguf", 175115616, "cb018338a7538a9814d994bfe54644c71eb7ed54e31eae2f721e45fd3c260da7"},
		},
	},
}

// All returns every registered set.
func All() []Set { return append([]Set(nil), registry...) }

// Lookup finds a set by name.
func Lookup(name string) (Set, error) {
	var names []string
	for _, s := range registry {
		if s.Name == name {
			return s, nil
		}
		names = append(names, s.Name)
	}
	sort.Strings(names)
	return Set{}, fmt.Errorf("unknown model set %q (known: %v)", name, names)
}

// Store is a directory models are downloaded to.
type Store struct {
	Dir    string
	Client *http.Client // nil means a client with sensible timeouts
	Log    func(format string, args ...any)
}

// DefaultDir is the data dir: $PHOTOS_RUNNER_DATA, else a folder under the
// user cache dir.
func DefaultDir() string {
	if d := os.Getenv("PHOTOS_RUNNER_DATA"); d != "" {
		return d
	}
	c, err := os.UserCacheDir()
	if err != nil {
		c = os.TempDir()
	}
	return filepath.Join(c, "photos-runner")
}

// Path is where a file of a set lives, downloaded or not.
func (s *Store) Path(set Set, file string) string {
	return filepath.Join(s.Dir, "models", set.Name, file)
}

// Present reports whether every file of the set exists at its pinned size.
func (s *Store) Present(set Set) bool {
	for _, f := range set.Files {
		if st, err := os.Stat(s.Path(set, f.Name)); err != nil || st.Size() != f.Size {
			return false
		}
	}
	return true
}

// Ensure downloads whatever of the set is missing, verifying each file.
func (s *Store) Ensure(ctx context.Context, set Set) error {
	for _, f := range set.Files {
		p := s.Path(set, f.Name)
		if st, err := os.Stat(p); err == nil && st.Size() == f.Size {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return err
		}
		s.logf("downloading %s/%s (%.1f MB)", set.Name, f.Name, float64(f.Size)/1e6)
		if err := s.download(ctx, f, p); err != nil {
			return fmt.Errorf("download %s/%s: %w", set.Name, f.Name, err)
		}
	}
	return nil
}

// Verify checks the size and SHA-256 of every file of the set. A missing file
// is an error.
func (s *Store) Verify(set Set) error {
	for _, f := range set.Files {
		if err := checkFile(s.Path(set, f.Name), f); err != nil {
			return fmt.Errorf("%s/%s: %w", set.Name, f.Name, err)
		}
	}
	return nil
}

func (s *Store) logf(format string, args ...any) {
	if s.Log != nil {
		s.Log(format, args...)
	}
}

func checkFile(path string, f File) error {
	fh, err := os.Open(path)
	if err != nil {
		return err
	}
	defer fh.Close()
	h := sha256.New()
	n, err := io.Copy(h, fh)
	if err != nil {
		return err
	}
	if n != f.Size {
		return fmt.Errorf("size %d, want %d", n, f.Size)
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != f.SHA256 {
		return fmt.Errorf("sha256 %s, want %s", got, f.SHA256)
	}
	return nil
}

// stall is how long a download may go without receiving a byte.
var stall = 60 * time.Second

// download fetches f to path by way of a .part file, resuming an interrupted
// attempt, then verifies it before moving it into place. It never reads more
// than the pinned size.
func (s *Store) download(ctx context.Context, f File, path string) error {
	part := path + ".part"
	fh, err := os.OpenFile(part, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer fh.Close()
	have, err := fh.Seek(0, io.SeekEnd)
	if err != nil {
		return err
	}
	if have > f.Size {
		if err := fh.Truncate(0); err != nil {
			return err
		}
		have = 0
		if _, err := fh.Seek(0, io.SeekStart); err != nil {
			return err
		}
	}
	if have < f.Size {
		ctx, cancel := context.WithCancelCause(ctx)
		defer cancel(nil)
		timer := time.AfterFunc(stall, func() { cancel(errors.New("download stalled")) })
		defer timer.Stop()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.URL, nil)
		if err != nil {
			return err
		}
		if have > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", have))
		}
		client := s.Client
		if client == nil {
			client = &http.Client{Transport: &http.Transport{ResponseHeaderTimeout: 30 * time.Second, Proxy: http.ProxyFromEnvironment}}
		}
		resp, err := client.Do(req)
		if err != nil {
			if cause := context.Cause(ctx); cause != nil {
				return cause
			}
			return err
		}
		defer resp.Body.Close()
		switch resp.StatusCode {
		case http.StatusPartialContent:
		case http.StatusOK:
			if err := fh.Truncate(0); err != nil {
				return err
			}
			if _, err := fh.Seek(0, io.SeekStart); err != nil {
				return err
			}
			have = 0
		default:
			return fmt.Errorf("GET %s: %s", f.URL, resp.Status)
		}
		buf := make([]byte, 1<<20)
		for have < f.Size {
			n, err := resp.Body.Read(buf)
			if n > 0 {
				timer.Reset(stall)
				if have+int64(n) > f.Size {
					return fmt.Errorf("server sent more than the pinned %d bytes", f.Size)
				}
				if _, werr := fh.Write(buf[:n]); werr != nil {
					return werr
				}
				have += int64(n)
			}
			if err == io.EOF {
				break
			}
			if err != nil {
				if c := context.Cause(ctx); c != nil {
					return c
				}
				return err
			}
		}
		if have != f.Size {
			return fmt.Errorf("got %d of %d bytes (run again to resume)", have, f.Size)
		}
	}
	if err := fh.Close(); err != nil {
		return err
	}
	if err := checkFile(part, f); err != nil {
		os.Remove(part) // a corrupt part must not be resumed
		return err
	}
	return os.Rename(part, path)
}
