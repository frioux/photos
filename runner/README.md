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
| `decode` | JPEG/PNG/GIF/WebP/BMP/TIFF/HEIC to an upright RGBA; EXIF dates (+offset, GPS clock), GPS, size |
| `render` | `lg` (2048 px) and `sm` (640 px) JPEGs, Catmull-Rom resampling |
| `ep` | ONNX Runtime init and the per-model execution-provider choice |
| `faces` | SCRFD detection, 5-point alignment, embedding, 160 px crops, swappable recognition models |
| `siglip` | SigLIP 2 image/text embeddings and the sentencepiece tokenizer |
| `caption` | supervised `llama-server` child, caption + tags parsing |
| `cluster` | brute-force cosine search, nearest-neighbour assignment (three tiers), clustering of unassigned faces, person-to-person similarity; the same-photo and same-time variants of all of those (`constrained.go`, used by `run`) |
| `sim` | replays the constrained rules on a mirror of the library in memory and measures them (`faces-sim`) |
| `faceeval` | same/different distributions, top-1, cluster purity and fragmentation |
| `pipeline` | per-file stages with timings |
| `cloud` | the Worker protocol: RPC over the hibernating WebSocket (reconnect with backoff, HTTP fallback), byte routes, capped downloads |
| `mirror` | every face embedding (and the model that made it) in memory, kept current with `PullFaces`, plus the "different people" decisions, with a disposable cache file |
| `runloop` | the work loop: claim, render, faces, image embeddings, assignment, clusters, reassign, similarity and merges, leases, yielding to games, `Report` |

No camera RAW (the HEIC and image libraries have none). No Python at runtime.

## Install

### macOS (Apple Silicon, tested on M2 Pro)

```sh
brew install go onnxruntime ffmpeg llama.cpp      # ffmpeg only for videos, llama.cpp only for captions
cd runner && go build -o runner .
```

`libonnxruntime.dylib` is found under `/opt/homebrew/lib` (override: `-ort-lib` or `$ORT_LIB`).
Tested with Homebrew onnxruntime 1.32.0 and `github.com/yalue/onnxruntime_go` v1.38.0 (cgo).
HEIC decoding is `github.com/gen2brain/heic` (libheif compiled to WebAssembly, run by wazero), so no
libheif install is needed.

### Linux (CUDA; run on an RTX 3070, driver 620.70)

**Trust.** With `-self-update` (the Linux unit has it) the runner downloads source from the Worker's HTTPS origin,
builds it on the machine and runs it. Whoever can deploy the Worker can therefore run code on that machine, as the user
the runner runs as. Nobody else can: the runner dials out only, `GET /runner/source` and the Worker's origin are the whole
channel, and the tarball is checked against the id the Worker named, not against any key. The Mac's launchd runner does
not update itself.

**Updates are automatic.** Deploying the Worker (`npm run deploy` in `../cloud`) is the only step: the Worker carries the
runner's source, wakes the machine through the Pi when its runner is on another source id, and the runner builds and
installs the new code itself and exits so that systemd starts it (`internal/selfupdate`; the wire is in
`../cloud/RUNNER.md`, "Updating itself"). It unpacks to `~/photos-runner/src.new`, runs the unpacked `service/linux-setup.sh`
and `go build` there with the environment `deploy-linux.sh` uses, smoke-tests `runner.new models`, swaps `src` and `runner`
in, and reinstalls the unit if it changed. A download that fails, or brings the old source because the deploy is still
rolling out, is tried seven times over about two minutes. Any other failure, or the last of those, leaves the old binary and source, is logged, and goes to the status
screen ("update failed: ..."); it is not tried again for that deploy. `~/.config/photos/env` is never touched. Only files git
tracks are in the source, so commit new files before deploying. `runner version` prints the source id a binary was built from
(`unknown` for a plain `go build`, which never updates). An update waits while a Steam game runs, as claims do. The
Worker wakes the machine for one only when the runner has told it its id, which it does whenever it is up: a machine
that has slept since before the Worker first had this code is updated the next time it wakes for anything.

`service/deploy-linux.sh [user@host]` is the bootstrap and the manual path (the first install, a machine whose runner cannot
build, or a deploy without the Worker). It stamps the binary with the same id (`node ../cloud/scripts/runner-source.mjs --id`; with
no node the binary has none and does not update itself) and does all of this from the Mac, with no root and nothing outside
`~/photos-runner` on the box: `service/linux-setup.sh` (run there over ssh) installs Go 1.26.5, the
ONNX Runtime GPU build and the CUDA/cuDNN runtime; the source is rsynced to `~/photos-runner/src` and built
there with cgo (a Mac cross-build would need a glibc cross-compiler); the unit and, if the box has none,
`~/.config/photos/env` are copied. It never enables or starts the unit
(a running one is restarted). Versions, pinned in `linux-setup.sh`:

- `github.com/yalue/onnxruntime_go` v1.38.0 is built on the ONNX Runtime **1.31.0** C headers, so
  ONNX Runtime 1.31.0. GitHub's release downloads were not reachable from here; the `onnxruntime-gpu`
  1.31.0 wheel on PyPI (CUDA 13.0 build) carries the same `libonnxruntime.so.1.31.0`,
  `libonnxruntime_providers_cuda.so` and `libonnxruntime_providers_shared.so`, and is unpacked as a zip
  (Python is used only at install time).
- That provider needs `libcublas(Lt).so.13`, `libcurand.so.10`, `libcudart.so.13` (CUDA 13.x) and cuDNN 9,
  taken from NVIDIA's PyPI wheels `nvidia-cuda-runtime`, `nvidia-cublas`, `nvidia-curand`,
  `nvidia-cuda-nvrtc` and `nvidia-cudnn-cu13`, flattened into `~/photos-runner/cuda` (1.7 GB). The driver
  reports CUDA 13.5, so CUDA 13.x libraries run.
- The unit sets `ORT_LIB`, `LD_LIBRARY_PATH` (`ort` and `cuda` directories) and `PHOTOS_RUNNER_DATA`;
  by hand, export the same.
- Videos (posters, hover previews, lengths, recording times and locations) need `ffmpeg` and `ffprobe` with libx264 on the
  `PATH`; they are the system's, not installed under `~/photos-runner`. On Nobara/Fedora: `sudo dnf install ffmpeg`
  (Nobara has the full build; on plain Fedora enable RPM Fusion first, as `ffmpeg-free` has no libx264).
  `linux-setup.sh` checks for them and says so if they are missing. Without them the runner logs the install hint
  once at start, does not claim `video` or `locate` work and does everything else.
- Captions need a CUDA `llama-server` (`-DGGML_CUDA=on`, `-llama-server /path`); not installed there.

The runner picks CUDA on Linux and falls back to CPU if the CUDA provider fails to initialise
(`internal/ep`); every result names the provider used. `PHOTOS_RUNNER_EP=cpu|coreml|cuda` overrides it.

## Models

Downloaded on first use to the data dir (`-data-dir`, `$PHOTOS_RUNNER_DATA`, default
`os.UserCacheDir()/photos-runner`), resumable through `.part` files, size-capped at the pinned size,
stall-guarded, and verified against the pinned SHA-256 before being moved into place. URLs are pinned
to commits of the Hugging Face repos. `runner models` lists them, `runner models download <names>`
fetches, `runner models verify` re-hashes. Starting the runner checks only that each file has the
pinned size, so when a model fails to load in a strange way, run `runner models verify` first: it hashes
the files and names the one that is wrong. Every result records the set name and a version string.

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
go run . faces-audit [-data dir] [-faces buffalo_l | -model name@version] [-json out.json] [-top 40] [-pairs 2000000] [-representatives 10]
go run . search photos/ "kids playing in the snow" [-top 10]
go run . render photo.heic -out thumbs/
go run . models [list|download|verify] [names...]
go run . run [-kinds render,video,locate,faces,embed,reassign] [-faces buffalo_l] [-batch 8] [-workers 3] [-stop-after N] [-reindex-faces]
```

The runner's `embed` work needs only `vision_model.onnx` of `siglip2_base` (372 MB) and fetches just that.

All output is JSON on stdout (`faces-eval` prints a table unless `-json -`; `-json file` writes both).

- `index`: per file `meta` (format, oriented size, EXIF orientation, `exif_original`, `exif_digitized` and `exif_modified` as written,
  `utc_offset` and `gps_time` (UTC) when present, GPS), `faces` (normalised 0..1 box and landmarks relative to the oriented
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
- `faces-audit`: a read-only report on the library's faces, made from the Worker's data (`$PHOTOS_CLOUD`,
  `$PHOTOS_RUNNER_TOKEN`, or `~/.config/photos/env`, as `run` finds them). It calls `PullFaces`, `PullPeople` and
  `PullDifferent` and nothing that changes anything, and loads no model (no ONNX Runtime needed): the faces of the model are
  selected by its `name@version`, which is `-faces`' set name with its pinned version (or `-model`, spelled out). It keeps its own
  mirror in `-data` (default: the data dir plus `/audit`, never the directory `run` uses), so a second run pulls only what
  changed. The report is plain text on stdout and, with `-json`, the same in JSON; people are ids only, with whether they are named.
  Sections: totals (faces by who placed them, people, faces with a date and a trustworthy date, photos); the top `-top` people by faces
  (user-placed and auto faces, earliest and latest trustworthy date, `twice`: photos holding two or more of their faces); people who
  share photos; cosine distributions (N, mean, p5, p25, median, p75, p95, p99, max and the share at or above 0.3 to 0.7) of faces in the
  same photo (overall, then in the same person, in different people, with an unassigned face) and of pairs of faces of the same person
  (user-placed only, and any assignment) or of different people (user-placed only) by the time between their photos' dates (under 3
  months, 3-12 months, 1-2 years, 2-5 years, over 5 years, unknown when either date is untrustworthy); and the most alike pairs of
  people with 20 or more dated faces, scored as `cluster.Similarities` does against all of the other person's faces and against only
  those dated within 12 months (with how many faces had such counterparts). A distribution with more than `-pairs` pairs is
  sampled down to that by a hash of a counter, the same sample every time; the alike pairs are chosen by `Similarities` with a floor
  of 0.2, the best 5 x `-top` (at least 200) scored exactly on a sample of up to 400 faces of the smaller person. Work is spread
  over all cores; 150,000 faces take a few seconds of compute after the pull.
- `faces-sim` replays the same-photo and same-time rules (below) on the library, in memory, and reports what they would have done. It
  reads the mirror exactly as `faces-audit` does (same `-data`, so the same cache; `-offline` on either command uses the cache with
  no call to the Worker and no credentials; otherwise only the three Pulls). It writes nothing anywhere; its defaults are `run`'s
  (`cluster.Default*`, defined once). Steps: (1) `-dissolve all|twice>=N|id,id` (default `twice>=3`) makes every automatically assigned face of those people
  unassigned; faces a user placed stay, people stay (possibly empty). With `-seeds` a named person with no face a user placed also keeps one face, as the Worker's rebuild does, and the seed rule above applies. (2) `-holdout` (default 0.5) of the photos with two or more faces,
  by a hash of the photo id, are hidden from the same-photo rules (also from the shared-photo count of merges) and used only to score.
  (3) Rounds (`-rounds`, default 4) of: constrained assignment of unassigned faces to people, best proposal first with a re-check
  per photo; constrained clustering of what is left into new groups; constrained merging of people and groups; until nothing changes.
  (4) The report: parameters; where the dissolved faces went (an existing person, a new group, nowhere), how many destinations cover
  50/80/90/95% of them, the sizes of the new groups; for each dissolved person the top 15 destinations with the date span of each;
  violations (below); the merges applied and the 20 lowest scoring. A violation is a pair of faces of a held-out photo, under `dupsim`
  cosine, that ended in one person or group; the rate is over all held-out pairs where both faces are assigned, shown over all faces
  and over pairs with a dissolved face, and for the library as it is now, with the number of photos that have a person twice before
  and after. Every parameter flag takes a comma-separated list and the command runs each combination, one summary row each
  (`-window 0,180,365,730` in days, 0 = off; `-samephoto on,off`; `-dupsim`, `-minsim`, `-k`, `-mutual on,off`, `-assign-k`,
  `-assign-minsim`, `-merge` (0 = no merging), `-maxshared` and `-sharedfrac` (-1 = no limit), `-cohesion`, `-undated keep,skip`); neighbour
  searches that two combinations share are done once. With the same-photo rule off only the first `-dupsim` is run (it then only
  sets the cosine violations are counted at). `-samephoto off -window 0` is the control: the old rules. Only faces with a trusted
  date (`mirror.Face.DateTrusted`) are dated; the rest are undated. About 100 s a run on 75,000 faces and 12 cores.
  `runner faces-sim -data DIR -offline -window 0,365 -samephoto off,on -json out.json`

- `search` embeds every image under the dir each time (no cache) and ranks them against the query.

### Assignment and clustering rules (`internal/cluster`)

Assignment follows the sketch (this is the plain rule; `run` applies it through `Matcher.MatchConstrained`, with the same-photo and
same-time rules below, and the plain rule is not exported, so nothing can pick it up by mistake): of the assigned faces, those of people the face was rejected from are
left out; the 5 nearest must all be one person and the nearest must reach similarity 0.5. Fewer than
5 assigned faces: the rule applies to those there are. Clustering links two faces when each is in the
other's 10 nearest and their cosine distance is at most 0.6, takes connected components, and keeps
those of at least 5 faces. Mutual links stop one common face from chaining two people together.
Brute force, deterministic (ties go to the lower index). The 0.5 and 0.6 are starting points to tune
with `faces-eval` on real photos.

**Three tiers: what users said first, then so a fragment can be absorbed.** An unnamed group made by clustering is provisional, but
if all groups voted, a face in a fragment of a known person would have its own group-mates for nearest
neighbours and stay put. So `cluster.Matcher` (through `MatchConstrained`; with an empty `Constraints` and `Occupancy` it is the plain rule) votes in three tiers. An *anchor* is a face of a person a
user has placed (a face a user put in them or a person the Worker's `PullPeople` says is named). Tier 1, only for a face whose person has a face a user placed (*confirmed*): over confirmed faces alone, if the nearest one of another person reaches 0.5 and beats the nearest of the face's own person by 0.05, the face moves to that person; if the own person reaches 0.5 and beats every other by 0.05, the face stays and no later tier is consulted; otherwise the next tiers decide. This is what separates look-alikes (siblings) whose automatic faces were mingled and would otherwise vouch for each other in tier 2; a person with no confirmed face skips the tier. Tier 2: the 5 nearest *anchors* must agree on one person and the nearest reach 0.5: the face moves
to that person, from an unnamed group or from nowhere. Tier 3, only for a face that is in no anchored person
(unassigned, or in a provisional group): the plain rule over every assigned face, which is how an
unnamed group keeps gaining faces by its own rule. A face in an anchored person moves only by tier 1 or 2 and
only to another anchored person, so provisional groups never pull a face out of someone a user cares
about. Unit tests with synthetic vectors (`cluster/matcher_test.go`, and a reassign pass against the fake
Worker): a fragment of eight faces of a named person is absorbed; a group of a different person is not.

### Same-photo and same-time rules (`cluster/constrained.go`, used by `run`)

`run` assigns, clusters and merges under these rules by default (flags below); `-window 0 -dup-sim 0` gives the plain rules. The
defaults, defined once in `cluster` for `run` and `faces-sim`, were measured with `faces-sim` on the real library (75,791 faces, of which a
27,237-face blob of several children and adults): with the same-photo rule on, `DupSim` 0.6 and a 365-day window, held-out mix-ups (two
faces of one photo in one person) fall from 12% of same-photo pairs to about 0.45%. Clustering with K 30 and MinSim 0.5 brings the dissolved
blob back as about 20 groups covering 90% of its faces; K 10 needed 270 groups.

Two things the rules above ignore. *Same photo*: two faces in one photo are different people unless their cosine reaches `DupSim`
(about 0.6; then it is the same face twice: a mirror, a photo of a photo, one face found twice). *Same time*: a face is shown to be a
person by that person's faces dated within `Window` (about 12 months) of its photo, since siblings look alike at one age but are
never the same age on one day. Each face carries `cluster.Meta{Photo, Taken}`; `Taken` is the zero time when unknown (use only
trusted dates), `Photo` 0 means unknown (the face is alone in its photo). `cluster.Constraints{Window, DupSim, NoUndated}`: a zero
`Window` or `DupSim` switches that rule off; an undated face is compared with every face unless `NoUndated`. With no dates and no
photo ids the results are the plain rules' (tested).

- `KNN(vecs, meta, KNNOptions) [][]Neighbor`: each face's K nearest within the window, spread over the cores, `Stop` honoured.
  `ClusterLinks(vecs, meta, knn, ConstrainedOptions)` then links mutual (or `Either`) neighbours with cosine at least `MinSim`
  strongest first, and refuses a link when the joined component would hold two faces of one photo under `DupSim` (per-component
  photo to faces maps, the small merged into the large); `ClusterConstrained` is both. 30,000 faces take about 25 seconds (27,000 about 5 on an M2 Pro).
- `Matcher.MatchConstrained(q, Meta, current, AssignOptions, Constraints, *Occupancy)` is the three-tier match, the one entry point, where the neighbours of a dated
  face are the assigned faces within the window (`Assigned.Meta` carries their dates) and a person with a different face of the same photo
  (per the `Occupancy`, built by `NewOccupancy(assigned)`) is never proposed. Several unassigned faces of a photo may want one person:
  `Occupancy.Accept(proposals, dupSim)` applies proposals best score first, re-checking each against what the person has in the
  photo by then, and returns those that stand.
- `MergeScores([]DatedPerson, MergeScoreOptions) []MergeScore` takes the pairs `Similarities` finds on the plain rule and scores them
  again: S's faces to their best 3 cosines in T within the window (faces with no counterpart are left out and counted), the same from T,
  the pair's score the lower of the two means, with the faces that took part, the photos the two share with a non-duplicate pair, each
  side's photos, and each side's own cohesion (best 3 to its own other faces within the window, not of the same photo).
  `PickMerges(pairs, MergeLimits)` picks merges: minimum score, most shared photos (absolute and as a share of the smaller side's
  photos), minimum faces taking part, cross score at least a share of the higher cohesion, margin over each unanchored person's
  runner-up, two anchored people never, each person once per pass. `MaxShared`, `MaxSharedFrac` and `Max` are limits, so 0 means none
  allowed; `cluster.NoLimit` (-1) says there is none.

What `run` does with them:

- Every face the mirror gives to a rule carries `cluster.Meta`: its photo, and its date only when `DateTrusted()` (a date from the
  picture itself). A face the runner has just stored has no date in the mirror until `PullFaces` sends it, and an undated face counts as
  near everything, so `afterBatch` pulls (as it always did, for corrections) before it assigns: the Worker sends a photo's date with each
  of its faces, and the new faces are newer than the watermark. A photo whose date arrives later (Dropbox metadata) only dates its
  faces for the next pass.
- Assignment (new faces, and `reassign`): `MatchConstrained` with an `Occupancy` of the assigned faces, then `Accept` takes proposals
  best first, so two faces of one photo never go to one person unless they are the same face. A face is never in conflict with itself.
  Tiers, rejections, user decisions and the parallelism of `reassign` are as before. The log says how many proposals were dropped.
- Clustering: `ClusterConstrained` with `-cluster-k`, `-cluster-minsim`, the window and `DupSim`. One pass takes up to 40,000
  unassigned faces (a rebuilt person of 27,000 in one window, about 5 s and a few hundred MB on the real mirror); more are swept in
  windows by id as before.
- Seed faces are of two kinds (`cluster.IsSeed`): (1) every face a user placed by hand, of any person whatever its size (the
  strongest statement there is; it still counts when ordinary assignment has grown the person far past 20 faces); (2) all the faces
  of a person who is named, or has a face a user placed, and holds fewer than `cluster.SeedMaxFaces` (20) faces. Kind 2 is what a
  rebuild of a named person leaves: its cover face, core faces, or the faces a user placed, and tens of thousands of
  unassigned faces. At most `cluster.MaxSeeds` (3000) seeds join a pool (the user-placed ones are thinned evenly, deterministically,
  and the log says so). The seed faces join the pool that `clusterUnassigned` clusters (in every window of a sweep), under the same
  rules. A cluster whose seed faces decide one person (and with at least `cluster.SeedMinCluster`, 5, faces in all) gives its
  unassigned faces to that person through `Assign`, scored by each face's best cosine to a seed face of that person in the cluster, after
  leaving out faces rejected from the person and checking the person's faces in each photo (`Occupancy`, as for assignment); it
  makes no new group. Seeds decide one person when the user-placed faces in the cluster are all one person's (guessed kind-2 seeds of
  others do not count against them, a user's word beats a guess), or, with no user-placed face in it, all its kind-2 seeds are one
  person's. User-placed faces of two people, or only guessed seeds of two, do not guess: its unassigned faces make a new unnamed group
  as usual. A cluster without a seed face is as before. Faces a user decided about never move. The log line `seed people` says how
  many seeds (of them how many user placed), clusters given to a person, faces and clusters with disagreeing seeds. Once the person holds 20 faces or more it is an
  ordinary anchored person and the three tiers of assignment take over: in a reassign pass the order is assignment first (the seed
  cannot yet outvote anything), then clustering (the person grows), then comparison and merges (an unnamed group of the same person
  that clustering split off now meets a person with enough faces to merge into), and the next pass assigns stragglers by the tiers.
  `faces-sim -seeds` replays it: each dissolved named person with no face a user placed keeps its first face as a seed, and
  user-placed faces of every person are seeds (the shared logic is `cluster.IsSeed`, `CapSeeds`, `SplitBySeeds` and `SeedProposals`).
- Merging: the pairs `Similarities` finds are what the Worker's suggestion list gets (the Worker hides people who are together).
  Pairs within 0.12 of the threshold are scored again by `MergeScores` (on the same candidates, not a second search) and `PickMerges`
  takes at most 25 with: score at least `-merge-threshold`; at least 5 faces taking part a side; at most 2 shared (non-duplicate)
  photos and at most 10% of the smaller side's photos; margin 0.05 over the runner-up for a side nobody placed a face in; not both
  anchored; not refused before (a `together` refusal from the Worker too); each person once. With `-dup-sim 0` shared photos are not
  counted. On the real mirror (873 people) the plain comparison takes about 0.5 s and the rescoring about 10 ms.

### Similar people (`cluster.Similarities`)

For two people, S the one with fewer faces and T the other: for each face of S, the mean of its 3 highest
cosine similarities to faces of T; the score is the mean of that over the faces of S, clipped to 0..1. No
centroid: for someone who spans years (a child) a centroid is the middle of faces that only look alike
neighbour by neighbour, and a stretch of their early years scores 0.44 against it in the synthetic ageing
test while this score is 0.74 (against 0.00 to 0.15 for strangers). Each face of S is matched with the
faces of T that look most like it (those of about its age); averaging the best three keeps one wrong face
from deciding; averaging over S makes a fragment of a person score as high as the whole of them. People with
fewer than 3 faces are left out. Representative faces: the 8 faces of S whose best match in T is highest and
the 8 faces of T that best match S, best first.

Cost for about 120,000 faces and 1,000 people: each person is cut to a deterministic spread of 48 faces
(by a hash of the face id, not the first photos). A cheap pass scores all 500,000 pairs on 8 faces a side; only each
person's best 24 pairs, and more of those within reach of the floor up to 96, get the full score; all of it
spread over the cores. Measured on this M2 Pro (12 cores) on synthetic ageing faces
(`RUNNER_SIM_SCALE=1 go test -run SimilarityAtScale -v ./internal/cluster`): 1,100 people and 122,000 faces
in 1.4 s; the worst case, 1,000 people who all look alike so that every candidate slot is used, in 4.2 s. The
pairs sent are those of at least 0.30 that are among the 15 best of at least one of their two people.
Choice of 0.30: on the 12-photo `faces-eval` set the different-person cosines peak at 0.14 (`buffalo_l`) and
the same-person median is 0.77 (p5 0.38); a best-3 mean over 48 faces of a stranger sits near 0.15 to 0.2,
and relatives higher, so 0.30 keeps the list to people with a real resemblance.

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
| `-kinds render,video,locate,faces,embed,reassign` | what to do (the default). `embed` loads the SigLIP 2 vision model, downloading it on first use, and is left out with a warning when it cannot be loaded (a restart tries again); `faces` and `reassign` need a face model; `render` alone loads none; `video` needs ffmpeg and ffprobe with libx264 and is left out with a warning when they are missing; `locate` (reads the location of videos indexed before locations were read: tags only, no uploads) needs the same tools and is left out with `video` |
| `-faces buffalo_l` | the face model set; its name and version (`buffalo_l@insightface-buffalo_l/det_10g+w600k_r50`) is what the Worker records and what the cache is keyed by |
| `-batch 8`, `-lease 900` | items per `Claim`, and their lease in seconds: the batch must fit in the lease |
| `-workers 3` | items in flight. Decode and network overlap; detection and embedding are one at a time (one GPU/CoreML session) and decoding or rendering at most two at a time |
| `-stop-after N` | stop after N items are claimed and settled (the smoke-test limit) |
| `-cluster-after 100` | new unassigned faces that make an idle clustering pass worthwhile (it also runs when the faces queue has drained) |
| `-similarity-after 500` | new faces that make comparing people worthwhile in the middle of a long backfill: at least this many, and a tenth of the library once that is bigger; and never sooner than ten times the last comparison took (at least 2 minutes) |
| `-window 365` | days within which faces count as evidence for each other when assigning, clustering and merging; 0 turns the same-time rule off |
| `-dup-sim 0.6` | cosine from which two faces of one photo are one face (a mirror, a photo of a photo); under it they are different people; 0 turns the same-photo rule off |
| `-cluster-k 30`, `-cluster-minsim 0.5` | neighbours per face and the weakest link when clustering unassigned faces |
| `-merge-threshold 0.62` | similarity score at which two people are proposed for an automatic merge (above 1: never) |
| `-yield-to-games` | like podpipes: while a Steam game runs, claim nothing, give back what is held, and unload the face model (Linux; on macOS it logs that it does nothing) |
| `-self-update` | when the Worker's source id is not this binary's, build and install it, then exit for systemd to restart (the Linux unit has it; off by default; see Linux above) |
| `-keep-awake` | on: hold a systemd sleep inhibitor while working and for a minute after; `-keep-awake=false` to leave the machine's sleep alone |
| `-reindex-faces` | call `RequeueFaces` for this model once, at start; never automatic |
| `-max-original-mb 256` | largest original downloaded for `render` |
| `-grace 1m` | after SIGINT or SIGTERM, how long items in flight may finish |
| `-data-dir` | the face cache `faces-mirror.bin` and `tmp/` (downloads, emptied at start and exit) |

**Loop.** The socket (`GET /runner/ws`) carries the calls and a ping every 15 s; it reconnects with a
1 s to 1 minute backoff, and while it is down calls go by `POST /runner/rpc`. Every connect and every
`{"wake":true}` triggers a `Claim` (its kinds are `reassign` first, then the others, so that a pass is not
starved and `next_at` also says when the quiet period of a wanted pass ends: there is no probing claim of
`reassign`; the `reassign_ready` and `auto_merge` of every `Claim` and `Report` are kept); after an empty one the runner sleeps until a wake or `next_at`
(never polls; at least 1 s past `next_at`, so a skewed clock cannot spin). Every call has a 60 s
deadline, replies are capped at 32 MiB, thumbnails at 16 MiB, originals at `-max-original-mb`.

- `render`: `OriginalLink`, stream the original to a temp file, decode (HEIC included), render `lg` and
  `sm`, `PUT` both, `Finish` with every EXIF date (`exif_original`, `exif_digitized`, `exif_modified`),
  `exif_offset`, `gps_time`, GPS and displayed size (a date or GPS the Worker would refuse is left out; if
  `Finish` answers `invalid` anyway it is retried with no metadata, so the thumbnails are never lost).
- `faces`: `GET` the `lg` thumbnail, detect and embed, `StoreFaces`, `PUT` each crop, `Finish`.
- `embed`: `GET` the `sm` thumbnail (`lg` when `sm` is under 224 px on a side), squash it to 224x224 (bilinear, no crop,
  each channel to -1..1), run the SigLIP 2 vision model alone, and `Finish` with the L2-normalised 768 floats. CPU on a
  Mac, CUDA on Linux (`internal/ep`). `-yield-to-games` unloads this model with the face model.
- Failures: a file that does not decode, is over the cap, or is gone from Dropbox is `permanent`;
  network errors, 5xx, `unavailable`, `internal` and everything else are temporary (the Worker's
  1/5/25/125 minute waits). A `conflict` (or `not_found` on a faces item) is stale: dropped, not
  retried and not failed. An item whose lease runs out while it is worked on is dropped, not failed.
- Leases: while a batch (or a reassign pass) is open, `Extend` moves the lease of every item not yet
  settled to a full `-lease` from now, each time half of it has gone, so that a batch that takes longer
  than a lease (a slow GPU, a long pass) loses nothing. An item `Extend` lists as `stale` is stopped and
  forgotten.
- `Release`: whatever was claimed and is not done goes back with `Release`, which does not count as a try:
  items not yet started at shutdown (SIGINT/SIGTERM stops claiming, lets the items already started finish
  for up to `-grace`, then releases the rest and saves the cache), items cut short by `-grace` running out,
  items whose lease ended before they were started, and everything held when a game starts. A `stale`
  entry is ignored: someone else has it or it is done.
- `-yield-to-games` (as in podpipes): a game is a process whose command line has `SteamLaunch AppId=` (Steam
  starts every game under a `reaper` with it), looked for in `/proc` every 3 s. When one appears the runner
  stops what it is doing (items in flight are cancelled, a reassign pass or clustering is abandoned),
  `Release`s what it holds, unloads the face model so the game has the GPU memory, and claims nothing,
  reporting "waiting for a game to finish"; when the game ends it loads the model again and claims. On macOS
  there is no `/proc` and no equivalent was looked for: the flag logs one warning and does nothing. While a game
  runs the runner holds no sleep inhibitor (see below).
- `-keep-awake` (default on; `-keep-awake=false` turns it off), as in podpipes but not tied to `-yield-to-games`:
  while the runner works it holds a systemd sleep inhibitor, a `systemd-inhibit --what=sleep` child process, so
  that a machine that suspends itself when idle does not do so in the middle of a batch or a clustering pass, and
  it lets go a minute after the work ends. Working is having work in hand: a batch of claimed items and what
  follows it, a reassign, clustering, similarity, an update of itself. Asking for work is not: a wake or a
  reconnect that ends in an empty `Claim` holds nothing, since on a desktop that restarts its idle timer whenever
  an inhibitor is let go (KDE does) a runner that held one at every wake would keep the machine up for good. It
  is not held while the runner waits for a wake with nothing due, while the Worker is unreachable, or while a
  game runs. When the wait is for
  a `next_at` less than 5 minutes away (the quiet period of a reassign, say) it is held through the wait, since
  a sleeping machine would not wake for a time the Worker has already given out. The child ends with the runner
  (it is killed at exit and also stops by itself if the runner is killed outright) and is started again, after
  5 s, if it dies while wanted. Without `systemd-inhibit` on the PATH (macOS, a Linux without systemd) the runner
  logs that once and does nothing. After a resume from suspend the socket that was open across it is found dead
  by the 45 s silence limit (the clock that counts it does not run while suspended, so at most 45 s of awake
  time), or at once by a failed ping write, and the runner dials again and claims.
- `Report` goes only when kinds, models, what is being worked on or the status line changed, and a
  change of the latter two not more than every 30 s.

**Mirror.** Every face's embedding is held in memory (2 KB each) and in `faces-mirror.bin`, with the
`PullFaces` watermark. At start the runner pulls from the watermark (with vectors, for what changed
while away), after each batch it pulls again (without vectors; it produced them), applying `gone`
markers, user moves and rejections. A face it has no vector for (another runner made it) makes it pull
everything again. A missing or damaged cache is rebuilt from the Worker. The cache is written at most
once every ten minutes and at exit. Each face carries the `model` `PullFaces` reports, and only faces of the
runner's own model are ever handed to assignment, clustering and similarity. The mirror also keeps the
"different people" decisions (`PullDifferent`, with its watermark in the cache).
Each face also has its photo's date (`Taken`, the zero time when unknown, never 0) and where it came from (`Source`, the Worker's
`taken_source`), from `taken_at` and `taken_source` of `PullFaces` (a stamp like `2019-07-04T12:34:56Z`; an offset, a fraction or no
zone parse too, anything else is unknown). `DateTrusted` says whether two photos' dates can be compared: true for the dates that
come from the picture (`media_info`, `exif_original`, `exif_digitized`, `exif_modified`, `gps`, `filename`), false for the file's modified times
(`client_modified`, `modified`) and for no date. The cache is version `PFM3`, which adds the two fields; a cache of
an older version is dropped and everything is pulled once. A Worker that sends no dates leaves them unknown.

**Assignment and clustering** follow the sketch, in the three tiers above: for each new face the 5 nearest
assigned faces (not a centroid), leaving out people the face was rejected from, must all be one person and
the nearest at least 0.5 similar; faces a user decided about (a person, or "not this person") are never
proposed. Proposals go in `Assign` (at most 1000 a call; scores are clamped to -1..1, since a float32 dot
product of two copies of a unit vector can come out a hair over 1 and the Worker refuses that), and what
the Worker applied goes into the mirror. The `reassign` item comes with the other kinds of a `Claim`
(see above). It is done before the rest of its batch, with its lease kept up by `Extend`: it pulls, re-runs the rule for
every unassigned and auto-assigned face (in parallel over the cores), sends the changes, clusters what is
left unassigned (`Clusters`, at most 200 groups of 5000 per call; faces that cluster with a seed person's faces go to her through `Assign` instead), compares people (below) and
`Finish`es. When the faces queue is empty and `-cluster-after` new faces are waiting (or the queue has
drained), the same clustering and comparison run alone.

**Similar people and automatic merges.** After a reassign pass, after a clustering pass, and in the middle
of a backfill (see `-similarity-after`), the runner pulls the "different people" decisions, scores
every pair of people (above) and replaces the Worker's list with `SimilarityReplace`: a new generation (the
millisecond clock, never lower than the last), 500 pairs a call, `final` on the last. Pairs a user decided are
different are never sent. A person known to be hidden (see "Protocol gaps") is left out.

**Suggested pictures and cores: `Representatives`.** At the end of the same pass, after the merges and the
similarity list, the runner computes `cluster.Typical` for every person that is not hidden and sends
`{"people": [{"person_id", "faces", "core"}]}`, at most 500 people a call (the Worker answers `stored` and
`skipped`). Only people whose faces changed since this process last sent them go (a count and a hash of
the face ids and of which a user placed; a restart sends everyone once). A failed call is logged and does not
fail the pass; a Worker that answers `unknown method` is asked once per process. `faces` (at most 12, best
first) are the faces to offer as the person's picture; `core` (at most 5) are faces that are certainly one
individual, the seeds of a rebuild. A face's typicality is the mean of its best half of cosines to a
deterministic sample of at most 300 of the person's faces (hash of the face id), so a mixed person
gives the dominant individual and a person of 13,000 faces costs 300 comparisons a face. `faces` take the most
typical first, never two of one photo, none within cosine 0.95 of one taken, at most 2 a calendar year while
there are enough years (undated faces count in no year; the newer first among equals). `core` starts from the
most typical face a user placed in the person, else the most typical, and adds up to four faces that are the
most like it (at least 0.5), each from another photo and under 0.95 to every one taken. A person of fewer than
3 faces gets them as they are. All 920 people of the real library (76,000 faces) take under a second;
`faces-audit -representatives n` times the computation on the cached mirror and prints the lists of
the n biggest people, the years of the suggestions and the lowest cosine inside each core.

When the Worker's `auto_merge` is on, the same pass proposes merges with `ProposeMerges`, a pair at a time
where all of these hold: the rescored pair (see "Same-photo and same-time rules") reaches `-merge-threshold`, with at most 2 photos in which they are different people; both people have at least 5 faces; not
both have a user-placed face or a name (the Worker never merges two named people; a person is taken as named
if the Worker says so, else if a user placed a face in them); no other person scores within 0.05 of the pair
for the side that is not placed (lookalikes make a merge a coin toss: it is left to the owner's suggestion list); not a pair the Worker refused before; at most 25 a pass and each person
in at most one of them. Refusals are counted by reason (`hidden`, `both_named`, `different`, `rejected`, `together`, ...), logged,
kept for the life of the process and never proposed again; applied merges move the faces in the mirror
(`from` into `into`, who decided about each unchanged) and the people are compared again before the list is
sent, so it holds no stale pair. Merges wait while faces of two models are in the library, until the
queue drains.

**Default threshold 0.62.** The score is a mean of each face's best three matches, so it rises above the
plain face-to-face cosine for the same person and for strangers alike. On the 12-photo `faces-eval` set
(`buffalo_l`) the same-person cosines have median 0.77 and p5 0.38, the different-person ones a maximum of 0.14
and a mean of 0.03 (`antelopev2`: 0.34 / 0.47 / 0.77 for same, maximum 0.18 for different). A merge is
undone by hand, so the threshold is set where two different people essentially cannot reach it: more than four times the
different-people maximum, and above the same-person p5, so the pairs of one person at very different ages
that score under it are left to the owner's list. It is a starting point to tune on a real library; the log line
`people compared` ends with how many pairs reach 0.80, 0.70, 0.62, 0.50, 0.40 and 0.30.

**Model changes.** Embeddings of different models are never compared: every face carries its model and
only the runner's own are matched. `-reindex-faces` sends `RequeueFaces` for the loaded model; the faces
of the old model stay in the mirror (they are counted and logged), are replaced as their photos are
done again, and take no part meanwhile. Assignment goes on with the new faces, which have only each
other to match until the old faces are replaced; automatic merging is held back until they are, or the
queue has drained, and then everything is reassigned once. Starting with another model and no
`-reindex-faces` warns, once, that the Worker's faces are of another model and nothing will happen to them.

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

Linux, a systemd user unit (`service/photos-runner.service`, which runs `runner run -self-update $PHOTOS_RUNNER_FLAGS`, so the
env file's flags keep working): `service/deploy-linux.sh` installs it and leaves it stopped and disabled; after that the
runner reinstalls the unit file itself when an update changes it. On the machine: `systemctl --user enable --now photos-runner`, logs with
`journalctl --user -u photos-runner -f`, and `sudo loginctl enable-linger "$USER"` to run without a login.
Stopping sends SIGTERM to the runner itself (`exec`), which finishes what is in flight within `-grace`;
`TimeoutStopSec=90` is above that. Models download on first use into `~/photos-runner/data`.

## Protocol gaps

Closed by the Worker's `Release`, `Extend`, the per-face `model` of `PullFaces`, and the `reassign_ready` and
`auto_merge` of `Claim` and `Report`, and `PullPeople` (who is named, hidden or gone): the runner now uses
all of them (above), and the workarounds they replaced (a pause until the queue drains, a probing `reassign`
claim, abandoning unstarted items to their lease, taking a person as placed only if a user put a face in
them) are gone.

Open:

- `Extend` of a `reassign` the Worker does not extend (corrections since its claim) gives the quiet
  period's end as `lease_until`, earlier than the lease. The runner keeps the longer of the two.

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

- The runner on Linux has not been run with captions (no CUDA `llama-server` installed) or `render` with a large HEIC load.
- Real-world accuracy and the 0.5 / 0.6 thresholds: only the 12-photo public-figure mini-set was run.
- AdaFace channel order (see above) follows its code, not a measurement.
- CoreML MLProgram is not used: it fails on the SigLIP vision model, and the NeuralNetwork format
  is used for the face models.
- `run -kinds faces,reassign` has been run against the live Worker (`Assign`, `Clusters`, a reassign pass, `SimilarityReplace`, `PullDifferent`, `ProposeMerges`). `render` against the live Worker, `-reindex-faces`, socket reconnects and SIGTERM handling were exercised only against the fake Worker.
- `render` does not convert an embedded ICC colour profile to sRGB (RUNNER.md asks for it); pixels are rendered as decoded.
- Reassign and clustering are brute force: a pass over 120,000 faces is about 7e12 multiply-adds, untried at that size. The similarity score was timed on synthetic faces, not a real library of that size.
- The merge threshold 0.62 and the similarity floor 0.30 are reasoned from the 12-photo set and a few live runs, not tuned on a labelled library.
- `-yield-to-games` was tested against a fake `/proc` only; it has not run on Linux beside a real game, and unloading the face model frees GPU memory only as far as ONNX Runtime releases it.
- `Release` and `Extend` against the live Worker: see the live-run note in the report; shutdown with items in flight was only exercised against the fake Worker.
