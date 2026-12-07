// Command runner is the home-machine half of the household photo index: the
// model pipeline (decode, render, faces, SigLIP embeddings, captions) plus a
// local command-line tool that runs it on local files and compares face
// models.
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/frioux/photos/runner/internal/ep"
	"github.com/frioux/photos/runner/internal/models"
)

const usage = `usage: runner <command> [flags]

commands:
  index <files or dirs>        decode, faces, image embedding, optional caption; JSON
  faces-eval <dir>             compare face models on a dir with one subfolder per person
  faces-audit [flags]          read-only report on the library's faces, dates and lookalikes ($PHOTOS_CLOUD, $PHOTOS_RUNNER_TOKEN)
  faces-sim [flags]            read-only replay of the same-photo and same-time rules on the library's faces
  search <dir> "<query>"       rank images by text with SigLIP 2
  render <file>                write the lg (2048 px) and sm (640 px) JPEGs
  run [flags]                  claim work from the Worker ($PHOTOS_CLOUD, $PHOTOS_RUNNER_TOKEN) and do it
  models [download|verify]     list, download or verify model sets
  version                      print the id of the source this binary was built from

common flags: -data-dir (or $PHOTOS_RUNNER_DATA), -ort-lib (or $ORT_LIB)
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	cmd, args := os.Args[1], os.Args[2:]
	var err error
	switch cmd {
	case "index":
		err = cmdIndex(ctx, args)
	case "faces-audit":
		err = cmdFacesAudit(ctx, args)
	case "faces-sim":
		err = cmdFacesSim(ctx, args)
	case "faces-eval":
		err = cmdFacesEval(ctx, args)
	case "search":
		err = cmdSearch(ctx, args)
	case "run":
		err = cmdRun(ctx, args)
	case "render":
		err = cmdRender(ctx, args)
	case "models":
		err = cmdModels(ctx, args)
	case "version":
		fmt.Println("source", cmp.Or(sourceID, "unknown"))
	case "help", "-h", "-help", "--help":
		fmt.Print(usage)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", cmd, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "runner:", err)
		os.Exit(1)
	}
}

// sourceID is the id of the source this binary was built from (the SHA-256 of the tarball the Worker serves at
// /runner/source), set by the build: go build -ldflags "-X main.sourceID=<id>". Empty is a dev build, which never
// updates itself.
var sourceID string

// common is the flags every command takes.
type common struct {
	dataDir string
	ortLib  string
}

func newFlags(name string, c *common) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.StringVar(&c.dataDir, "data-dir", models.DefaultDir(), "where models are kept ($PHOTOS_RUNNER_DATA)")
	fs.StringVar(&c.ortLib, "ort-lib", "", "path to libonnxruntime ($ORT_LIB)")
	return fs
}

// parse reads flags that may come before, between or after positional args.
func parse(fs *flag.FlagSet, args []string) ([]string, error) {
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		args = fs.Args()
		if len(args) == 0 {
			return pos, nil
		}
		pos = append(pos, args[0])
		args = args[1:]
	}
}

func (c *common) store() *models.Store {
	return &models.Store{Dir: c.dataDir, Log: func(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) }}
}

func (c *common) initORT() error { return ep.Init(c.ortLib) }

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
