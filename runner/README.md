# runner

The home-machine half of the household photo index. It does all model work: decode (including
HEIC), `lg`/`sm` thumbnail rendering, face detection and embedding, SigLIP 2 image and text
embeddings, captions, and nearest-face assignment and clustering as pure functions.

This directory is the model core, a local CLI that runs on local files, and `run`, which connects to the
Worker (`../cloud`, protocol in `../cloud/RUNNER.md`) and does its model work.

Go module `github.com/frioux/photos/runner`; `main.go` wires flags to `internal/<pkg>`:

| Package | Concern |
| --- | --- |
| `models` | registry of pinned model sets, resumable `.part` downloads, SHA-256 verify |
| `decode` | JPEG/PNG/GIF/WebP/BMP/TIFF/HEIC to an upright RGBA; EXIF time (+offset), GPS, size |
| `render` | `lg` (2048 px) and `sm` (640 px) JPEGs, Catmull-Rom resampling |
| `ep` | ONNX Runtime init and the per-model execution-provider choice |
| `faces` | SCRFD detection, 5-point alignment, embedding, 160 px crops, swappable recognition models |
| `siglip` | SigLIP 2 image/text embeddings and the sentencepiece tokenizer |
| `caption` | supervised `llama-server` child, caption + tags parsing |
| `cluster` | brute-force cosine search, nearest-neighbour assignment, clustering of unassigned faces |
| `faceeval` | same/different distributions, top-1, cluster purity and fragmentation |
| `pipeline` | per-file stages with timings |
| `cloud` | the Worker protocol: RPC over the hibernating WebSocket (reconnect with backoff, HTTP fallback), byte routes, capped downloads |
| `mirror` | every face embedding in memory, kept current with `PullFaces`, with a disposable cache file |
| `runloop` | the work loop: claim, render, faces, assignment, clusters, reassign, `Report` |

No camera RAW (the HEIC and image libraries have none). No Python at runtime.

## Install

### macOS (Apple Silicon, tested on M2 Pro)

```sh
brew install go onnxruntime llama.cpp      # llama.cpp only for captions
cd runner && go build -o runner .
```

`libonnxruntime.dylib` is found under `/opt/homebrew/lib` (override: `-ort-lib` or `$ORT_LIB`).
Tested with Homebrew onnxruntime 1.32.0 and `github.com/yalue/onnxruntime_go` v1.38.0 (cgo).
HEIC decoding is `github.com/gen2brain/heic` (libheif compiled to WebAssembly, run by wazero), so no
libheif install is needed.

### Linux (not run here; see "Unverified")

You need Go with cgo (`gcc`), and:

1. **A GPU build of `libonnxruntime.so`.** Download the `onnxruntime-linux-x64-gpu-<version>.tgz`
   archive for the version you pick from the
   [onnxruntime GitHub releases](https://github.com/microsoft/onnxruntime/releases), and point
   `-ort-lib` or `$ORT_LIB` at the real versioned file in its `lib/` directory (e.g.
   `libonnxruntime.so.1.31.0`, *not* the `libonnxruntime.so` symlink, and keep the
   `libonnxruntime_providers_cuda.so` and `libonnxruntime_providers_shared.so` files beside it).
2. **The CUDA and cuDNN that build was made for.** From the
   [CUDA execution provider page](https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html):
   ONNX Runtime 1.27.x to 1.30.x GPU packages are built for **CUDA 13.0 + cuDNN 9.x** by default (they
   need CUDA 13.0 or newer), with separate **CUDA 12.x** packages built with **CUDA 12.8** (need CUDA
   12.8 or newer); 1.21.x to 1.26.x are CUDA 12.8 + cuDNN 9.x. cuDNN 8.x and 9.x are not
   interchangeable. Per the
   [install page](https://onnxruntime.ai/docs/install/): add the CUDA `lib64` and cuDNN `lib`
   directories to `LD_LIBRARY_PATH`; cuDNN 9.x needs zlib; use an `en_US.UTF-8` locale.
3. **Match the ONNX Runtime version to `onnxruntime_go`.** Its README says v1.38.0 is built on the
   1.31.0 C API headers and "will probably only work with version 1.31.0 of the onnxruntime shared
   libraries" (the Mac build here ran fine on 1.32.0, so a nearby version may work). It also says CUDA
   needs a CUDA-enabled shared library and a CUDA version that library supports. The docs table above
   stops at 1.30.x; I did not find a 1.31 row, so check the page for the 1.31 build you download.
4. **llama.cpp for captions:** build `llama-server` with CUDA (`-DGGML_CUDA=on`) and pass
   `-llama-server /path/to/llama-server`.

The runner picks CUDA on Linux and falls back to CPU if the CUDA provider fails to initialise
(`internal/ep`). `PHOTOS_RUNNER_EP=cpu|coreml|cuda` overrides it. The code cross-builds and vets
clean for linux/amd64 (`CC=x86_64-linux-musl-gcc CGO_ENABLED=1 GOOS=linux GOARCH=amd64 go vet ./...`,
using Homebrew's `musl-cross`); it has never been executed on Linux or on a GPU.

## Models

Downloaded on first use to the data dir (`-data-dir`, `$PHOTOS_RUNNER_DATA`, default
`os.UserCacheDir()/photos-runner`), resumable through `.part` files, size-capped at the pinned size,
stall-guarded, and verified against the pinned SHA-256 before being moved into place. URLs are pinned
to commits of the Hugging Face repos. `runner models` lists them, `runner models download <names>`
fetches, `runner models verify` re-hashes. Every result records the set name and a version string.

| Set | What | Size | Licence |
| --- | --- | --- | --- |
| `buffalo_l` | SCRFD det_10g + ArcFace R50 `w600k_r50` (immich-app/buffalo_l) | 191 MB | InsightFace weights: non-commercial research only |
| `antelopev2` | SCRFD det_10g + ArcFace R100 `glintr100` (immich-app/antelopev2) | 278 MB | InsightFace weights: non-commercial research only |
| `auraface` | SCRFD det_10g + AuraFace R100 `glintr100` (fal/AuraFace-v1) | 278 MB | Apache-2.0 |
| `adaface_ir101` | SCRFD det_10g + AdaFace IR-101 (ludovitkramar/adaface-ir101-onnx, WebFace12M) | 278 MB | AdaFace code MIT; weights trained on WebFace12M, research use |
| `siglip2_base` | SigLIP 2 base patch16-224 vision + text ONNX, sentencepiece model (onnx-community) | 1.5 GB | Apache-2.0 |
| `gemma4_12b` | Gemma 4 12B QAT Q4_0 GGUF + mmproj (google), served by llama-server | 7.2 GB | Gemma terms of use |

All four face sets take a 112x112 crop aligned to the ArcFace 5-point template and return 512 floats,
which are L2-normalised. I checked each file's input and output with onnxruntime: all take
`[N,3,112,112]` float input and give `[1,512]`; the input is `(byte - 127.5) / 127.5`. They differ in
channel order: the InsightFace and AuraFace models take RGB, AdaFace takes BGR (as its reference
code does). On the 12-photo mini-set below RGB and BGR gave almost the same AdaFace numbers
(d' 4.11 vs 4.05), so that set cannot confirm the order; BGR follows AdaFace's own code. Detection is
the same SCRFD file in every set (identical SHA-256), at a 640 px input.

Another face model is one more entry in `internal/models` and `internal/faces` (`specs`).

Captions: `-caption-model` takes a set name or the path of any vision GGUF (with `-caption-mmproj`).
A GGUF already on disk can be used without downloading, e.g. podpipes' copy of Gemma 4.

## Commands

```sh
go run . models download buffalo_l siglip2_base      # fetch what tests and commands need
go run . index photos/ [-faces buffalo_l] [-caption] [-embeddings] [-crops dir] [-render dir]
go run . faces-eval people/ -models buffalo_l,antelopev2,auraface,adaface_ir101 [-json out.json]
go run . search photos/ "kids playing in the snow" [-top 10]
go run . render photo.heic -out thumbs/
go run . models [list|download|verify] [names...]
go run . run [-kinds render,faces,reassign] [-faces buffalo_l] [-batch 8] [-workers 3] [-stop-after N] [-reindex-faces]
```

All output is JSON on stdout (`faces-eval` prints a table unless `-json -`; `-json file` writes both).

- `index`: per file `meta` (format, oriented size, EXIF orientation, capture time as written plus
  `utc_offset` when present, GPS), `faces` (normalised 0..1 box and landmarks relative to the oriented
  image, det score, pixel size, optional embedding and crop file), `image_embedding`, `caption`, the
  model name+version+provider of each stage, and `timings_ms`. Faces are detected on the `lg` render,
  so the 40 px minimum applies at 2048 px long edge. Defaults: `-min-score 0.6`, `-min-size 40`.
  A failing file records `error` and the batch continues.
- `faces-eval <dir>`: one subfolder per person (label = folder name). By default each photo
  contributes only its largest face (`-all-faces` changes that). Per model: same-person and
  different-person cosine distributions (mean/std/percentiles), d', the best same/different
  threshold with its TPR/FPR, leave-one-out top-1 nearest-neighbour accuracy, and clustering purity,
  fragmentation (mean clusters per person) and unclustered share, using `-min-cluster` (default 5),
  `-max-dist` (0.6) and `-knn` (10). Use a small `-min-cluster` on tiny sets.
- `search` embeds every image under the dir each time (no cache) and ranks them against the query.

### Assignment and clustering rules (`internal/cluster`)

Assignment follows the sketch: of the assigned faces, those of people the face was rejected from are
left out; the 5 nearest must all be one person and the nearest must reach similarity 0.5. Fewer than
5 assigned faces: the rule applies to those there are. Clustering links two faces when each is in the
other's 10 nearest and their cosine distance is at most 0.6, takes connected components, and keeps
those of at least 5 faces. Mutual links stop one common face from chaining two people together.
Brute force, deterministic (ties go to the lower index). The 0.5 and 0.6 are starting points to tune
with `faces-eval` on real photos.

## Running against the Worker (`run`)

```sh
go build -o runner . && ./runner run            # reads PHOTOS_CLOUD and PHOTOS_RUNNER_TOKEN
./runner run -kinds faces -stop-after 20        # a bounded try: 20 items, then exit
```

Configuration is the environment: `PHOTOS_CLOUD` (the Worker's base URL) and `PHOTOS_RUNNER_TOKEN`
(its `RUNNER_TOKEN`). Unset variables are read from `~/.config/photos/env` (`KEY=value` lines, mode 600;
the token is never logged or printed). Flags:

| Flag | |
| --- | --- |
| `-kinds render,faces,reassign` | what to do. `faces` and `reassign` need a face model; `render` alone loads none |
| `-faces buffalo_l` | the face model set; its name and version (`buffalo_l@insightface-buffalo_l/det_10g+w600k_r50`) is what the Worker records and what the cache is keyed by |
| `-batch 8`, `-lease 900` | items per `Claim`, and their lease in seconds: the batch must fit in the lease |
| `-workers 3` | items in flight. Decode and network overlap; detection and embedding are one at a time (one GPU/CoreML session) and decoding or rendering at most two at a time |
| `-stop-after N` | stop after N items are claimed and settled (the smoke-test limit) |
| `-cluster-after 100` | new unassigned faces that make an idle clustering pass worthwhile (it also runs when the faces queue has drained) |
| `-reindex-faces` | call `RequeueFaces` for this model once, at start; never automatic |
| `-max-original-mb 256` | largest original downloaded for `render` |
| `-grace 1m` | after SIGINT or SIGTERM, how long items in flight may finish |
| `-data-dir` | the face cache `faces-mirror.bin` and `tmp/` (downloads, emptied at start and exit) |

**Loop.** The socket (`GET /runner/ws`) carries the calls and a ping every 15 s; it reconnects with a
1 s to 1 minute backoff, and while it is down calls go by `POST /runner/rpc`. Every connect and every
`{"wake":true}` triggers a `Claim`; after an empty one the runner sleeps until a wake or `next_at`
(never polls; at least 1 s past `next_at`, so a skewed clock cannot spin). Every call has a 60 s
deadline, replies are capped at 32 MiB, thumbnails at 16 MiB, originals at `-max-original-mb`.

- `render`: `OriginalLink`, stream the original to a temp file, decode (HEIC included), render `lg` and
  `sm`, `PUT` both, `Finish` with EXIF time, GPS and displayed size (a time or GPS the Worker would
  refuse is left out; if `Finish` refuses the metadata anyway it is retried without it).
- `faces`: `GET` the `lg` thumbnail, detect and embed, `StoreFaces`, `PUT` each crop, `Finish`.
- Failures: a file that does not decode, is over the cap, or is gone from Dropbox is `permanent`;
  network errors, 5xx, `unavailable`, `internal` and everything else are temporary (the Worker's
  1/5/25/125 minute waits). A `conflict` (or `not_found` on a faces item) is stale: dropped, not
  retried and not failed. An item whose lease runs out is dropped, not failed.
- Shutdown (SIGINT/SIGTERM): stops claiming, finishes the items already started (up to `-grace`),
  saves the cache. Items claimed but not started are left alone, so they come back when their lease
  runs out (see "Protocol gaps").
- `Report` goes only when kinds, models, what is being worked on or the status line changed, and a
  change of the latter two not more than every 30 s.

**Mirror.** Every face's embedding is held in memory (2 KB each) and in `faces-mirror.bin`, with the
`PullFaces` watermark. At start the runner pulls from the watermark (with vectors, for what changed
while away), after each batch it pulls again (without vectors; it produced them), applying `gone`
markers, user moves and rejections. A face it has no vector for (another runner made it) makes it pull
everything again. A missing, damaged or other-model cache is rebuilt from the Worker. The cache is
written at most once a minute and at exit.

**Assignment and clustering** follow the sketch: for each new face the 5 nearest assigned faces (auto or
user; not a centroid), leaving out people the face was rejected from, must all be one person and the
nearest at least 0.5 similar; faces a user decided about (a person, or "not this person") are never
proposed. Proposals go in `Assign` (at most 1000 a call), and what the Worker applied goes into the
mirror. The `reassign` item is claimed on start, on a wake, and when its `next_at` falls due, with a one
hour lease of its own: it pulls, re-runs the rule for every unassigned and auto-assigned face (in
parallel over the cores), sends the changes, clusters what is left unassigned (`Clusters`, at most 200
groups of 5000 per call) and `Finish`es. When the faces queue is empty and `-cluster-after` new faces
are waiting (or the queue has drained), the same clustering runs alone.

**Model changes.** Embeddings of different models are not comparable. `-reindex-faces` sends
`RequeueFaces` for the loaded model and puts the cache in a "reindexing" state, which survives restarts:
no assignment, clustering or reassign happens until a `faces` claim finds the queue drained, because
the mirror may hold faces of both models (`PullFaces` does not say which model made a face). When it
drains, everything is reassigned once. Starting with another model and a cache for the first one only
rebuilds the cache and warns.

## Service

macOS, a launchd user agent (starts at login, restarts if it stops; log in
`~/Library/Logs/photos-runner.log`). Put `PHOTOS_CLOUD`, `PHOTOS_RUNNER_TOKEN` and optionally
`PHOTOS_RUNNER_FLAGS="-workers 3"` in `~/.config/photos/env` (mode 600), then:

```sh
go build -o runner .
service/install.sh            # install (or reinstall) and start
service/install.sh restart    # after rebuilding the binary
service/install.sh remove
```

Linux, a systemd user unit (`service/photos-runner.service`, the commands are at its top): build for
the machine, put the binary at `~/photos-runner/runner`, copy the unit to `~/.config/systemd/user/`,
write the same `~/.config/photos/env` (add `ORT_LIB=/path/to/libonnxruntime.so.X.Y.Z` and the CUDA
`LD_LIBRARY_PATH` there, see "Linux"), then `systemctl --user enable --now photos-runner` and
`sudo loginctl enable-linger "$USER"`. Models download on first use into the data dir.

## Protocol gaps found while building `run`

1. No way to extend or give back a lease. Items claimed but not started at shutdown, or whose lease
   ran out while working, cost an attempt (five and the photo is `failed`) and wait out the lease. A
   `Release` call (or a lease extension) would fix it. Mitigation: small batches, a lease that covers them.
2. `PullFaces` entries do not say which model made a face, so after a model change the runner must
   stop assigning until the queue drains (above). A `model` field per face would remove that.
3. `Claim` for `reassign` has no cheap "is it wanted" answer except claiming it; the runner probes on
   start, on wakes, and at `next_at`.

## Tests

```sh
go vet ./... && go test ./...
```

Tests that need models skip with a message naming the command that fetches them
(`go run . models download buffalo_l antelopev2 auraface adaface_ir101 siglip2_base`); point
`PHOTOS_RUNNER_DATA` at a dir that has them. `internal/runloop` tests run the loop against `fake_test.go`, an in-memory Worker (httptest and a WebSocket) that implements `../cloud/RUNNER.md`; they need no models.
`RUNNER_TEST_CAPTION=1` also runs the real
llama-server and Gemma (needs `gemma4_12b`, loads about 7 GB). Fixtures and their licences are in
`testdata/README.md`; the SigLIP token-id reference is `internal/siglip/testdata/tokenizer_reference.json`
(generated once, offline, by `make_tokenizer_reference.py`).

## Results on this Mac (M2 Pro, ONNX Runtime 1.32.0)

HEIC orientation: tested on three camera-original iPhone 12 Pro HEICs (coded 4032x3024, `irot` box
plus EXIF Orientation 8 or 6). libheif applies the `irot`; the decoder returns 3024x4032 upright and
EXIF orientation is **not** applied again (doing so would double-rotate). Checked by eye on two
files (both rotation directions) and by the unit test on the committed one.

SigLIP tokenizer parity: 16 strings (lowercase and mixed case, punctuation, accents, CJK, emoji,
repeated spaces, newline, one over 64 tokens that truncates) give identical ids to the published
`tokenizer.json` (Hugging Face tokenizers) and `tokenizer.model` (sentencepiece), after lowercasing
and with `<eos>` (id 1) appended and zero padding to 64.

Stage timings (median; `-render` on; images are 960 px mini-set faces, 800 px scenes, one 12 MP HEIC):

| Stage | Time |
| --- | --- |
| decode JPEG 960 px | 14 ms |
| decode HEIC 12 MP (WebAssembly libheif) | 166 ms |
| resize to `lg` (2048) from 12 MP | 278 ms |
| render `lg` / `sm` JPEG from 12 MP, including resize | 325 / 162 ms |
| SigLIP 2 image embedding (CPU, 224 px) | 81 ms |
| SigLIP 2 text embedding (CPU) | 25 ms |
| caption + tags, Gemma 4 12B, 640 px, after load | about 4 s; first request 8 to 11 s (server start and load) |

Face stages per face model, CoreML (NeuralNetwork) versus CPU:

| Model | Detect, CoreML | Detect, CPU | Embed per face, CoreML | Embed per face, CPU |
| --- | --- | --- | --- | --- |
| `buffalo_l` | 46 ms | 81 ms | 11 ms | 53 ms |
| `antelopev2` | 44 ms | 80 ms | 15 ms | 92 ms |
| `auraface` | 44 ms | 79 ms | 14 ms | 92 ms |
| `adaface_ir101` | 56 ms | 81 ms | 37 ms | 95 ms |

(Detect is per image at the 640 px detector size.)

`faces-eval testdata/faces -min-cluster 2`: 12 photos, 4 people, 3 photos each, one face each:

| Model | Same mean | Diff mean | d' | Top-1 | Clusters | Purity | Fragmentation | Unclustered |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `buffalo_l` | 0.655 | 0.028 | 4.31 | 12/12 | 4 | 1.00 | 1.00 | 8% |
| `antelopev2` | 0.700 | 0.018 | 5.36 | 12/12 | 4 | 1.00 | 1.00 | 0% |
| `auraface` | 0.619 | 0.102 | 3.35 | 12/12 | 4 | 1.00 | 1.00 | 8% |
| `adaface_ir101` | 0.644 | 0.025 | 4.05 | 12/12 | 4 | 1.00 | 1.00 | 8% |

Twelve photos cannot rank these models; every one is perfect on top-1 and purity. d' and the
tightness of the tails (AuraFace's different-person maximum 0.26 against its same-person minimum
0.28) hint at the order, but use `faces-eval` on a folder of your own labelled photos for the
bake-off.

## Unverified

- Linux and CUDA: never executed. Build and vet are clean for linux/amd64 only.
- CUDA/cuDNN versions above come from the docs; the exact 1.31 row and the GPU archive file name
  were not confirmable from this machine (the GitHub releases API returned 404 here).
- Real-world accuracy and the 0.5 / 0.6 thresholds: only the 12-photo public-figure mini-set was run.
- AdaFace channel order (see above) follows its code, not a measurement.
- CoreML MLProgram is not used: it fails on the SigLIP vision model, and the NeuralNetwork format
  is used for the face models.
- `run` against the live Worker: only `-kinds faces` was tried (40 photos, an empty people table, so no `Assign` or `Clusters` call ever left the machine live; they are covered by the fake Worker tests). `render` against the live Worker, `reassign`, `-reindex-faces`, socket reconnects and SIGTERM handling were exercised only against the fake Worker.
- `render` does not convert an embedded ICC colour profile to sRGB (RUNNER.md asks for it); pixels are rendered as decoded.
- Reassign and clustering are brute force: a pass over 120,000 faces is about 7e12 multiply-adds, untried at that size.
