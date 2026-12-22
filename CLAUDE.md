# photos

A household photo index over one Dropbox account: search by people, date, folder and, later, text.
Dropbox stays the only store of originals, and the app never writes to it except one call: a photo a user deleted
(Recently deleted, undoable) is deleted from Dropbox an hour later (`files/delete_v2`, scope `files.content.write`,
`Library.deleteStep`). Product design, data model, Dropbox details and build order
are in `Dropbox photo index design sketch.md`; where that sketch and this file disagree, this file wins.

## Stack (decided, do not relitigate)
The shape is podpipes' (`../podpipes`, see its `cloud/CLAUDE.md`), not the sketch's D1, Queues, Vectorize
and Cloudflare container.

- `cloud/`: one TypeScript Cloudflare Worker serves static assets (Vite build) and the JSON API under `/api/`.
  `../foolish-trips` and `../invites` are the reference for stack, auth and code style.
  - State lives in Durable Objects with SQLite storage. No D1, no KV, no Queues, no Vectorize.
    - `Directory` (single instance): users with roles `owner`, `editor`, `viewer`; passkeys; sessions; invites.
    - `Library` (single instance): photos, faces, people, jobs, sync state, the Dropbox refresh token.
  - R2 holds thumbnails and face crops.
  - Work that the sketch gives to Queues is rows in a `jobs` table, driven by Durable Object alarms for
    Worker-side stages (Dropbox sync, thumbnails, dates) and claimed by the runner for model stages.
  - Frontend: Vite + Preact + TypeScript, hand-rolled router and store, no UI or CSS framework.
  - The map (`/map`) is the same query drawn on a map: Leaflet, loaded only there, over OpenStreetMap's public tiles, so
    their servers see which areas are looked at (never a photo). `GET /api/map` gathers the photos with a position into a
    grid per zoom level; an area is one more filter (`box=west,south,east,north`) on every list.
  - Auth: passkeys only, `@simplewebauthn`. Cookie sessions. Invites carry a role.
- `runner/`: a process on a home GPU machine (Linux with CUDA, or Apple Silicon) that does all model work:
  face detection and embedding, nearest-face assignment, clustering, image embeddings, captions, and
  rendering files Dropbox cannot thumbnail.
  - It only dials out: a bearer `RUNNER_TOKEN`, an RPC endpoint and a hibernating WebSocket, as in podpipes.
  - It keeps no store of its own. The Worker's `Library` object is the only implementation of the job
    state machine (podpipes has two and they drift).
  - Language: Go, no Python at runtime. A spike on an M2 Pro ran every stage from Go: SCRFD and ArcFace and
    SigLIP 2 through `yalue/onnxruntime_go` (cgo, needs `libonnxruntime` installed), HEIC through
    `gen2brain/heic`, and captions through a `llama-server` child process as podpipes does. On the Mac the
    face models are fastest on CoreML (NeuralNetwork format) and SigLIP on CPU. SigLIP on CUDA is not yet tried.
  - Videos: `ffmpeg` and `ffprobe` (with libx264) are the runner's one system dependency besides `libonnxruntime`
    (`brew install ffmpeg`; `sudo dnf install ffmpeg` on Nobara). The `video` kind makes the poster (the video's
    thumbnails), a three-second muted hover clip (`thumbs/{id}/preview.mp4`, served with Range), the length and the
    recording time, reading the Dropbox temporary link directly. A runner without ffmpeg does not claim `video`.
  - Image embeddings (`embed`): every photo with a thumbnail, from its `sm` thumbnail (`lg` when `sm` is under 224 px on
    a side), with the SigLIP 2 vision model alone (372 MB, downloaded by the runner on first use). A runner that cannot
    load it does not claim `embed`, and `embed` work wakes the machine only if the runner last reported that kind.
  - Gemma 4 thinks by default: caption requests need `"chat_template_kwargs":{"enable_thinking":false}`.
- The Linux runner updates itself: `npm run deploy` is the only step. A build step in `cloud/` packs the tracked
  runner source (less tests and testdata) into a deterministic tarball bundled in the Worker, its SHA-256 the source id;
  the runner (`-self-update`, in the Linux unit) reports the id it was built from, and when the Worker is on another one
  the `Library` has the Pi wake the machine, which downloads `GET /runner/source`, verifies it, builds and smoke-tests it
  beside the old install, swaps it in and exits for systemd to restart. A failure keeps the old code and shows on the
  status screen; one failure per id stops the waking. This means whoever can deploy the Worker can run code on that
  machine (`runner/README.md`). `service/deploy-linux.sh` is the bootstrap and stamps the same id.
- A Raspberry Pi on the LAN wakes the runner's machine (`service/pi/`, podpipes' script unchanged): it holds a WebSocket
  to the Worker's `GET /wake` (own `WAKE_TOKEN`), and the `Library` pushes `{"wake":true,"reason"}` when the runner is
  absent and has work it could claim; the Pi sends Wake-on-LAN.
- Text search: a caption and tags per photo are written at index time and searched as text in the Worker,
  so search works while the runner is asleep. Image-embedding search runs on the runner and a query wakes it.
- Tags are rows in `photo_tags` (`model` or `user`; a person's removal is a row kept so a new caption does not bring it
  back), and `photos.tags` is only their cache, written by `refreshTags`. People add and remove them in the lightbox, the
  chips row and the select bar, and `tag=` (repeating, ANDed) is the exact filter everywhere a filter applies. A tag with
  an underscore is hidden (`hiddenTag`): left out of lists and suggestions, never typeable, yet filterable; the app's own
  tags (albums, smart tags) use it.
- Smart tags: a household defines any number up to 30 (a name, 1 to 40 characters and unique without regard to case, and an
  optional description; `smart_tags` in the `Library`; `GET`, `POST /api/smart`, `PATCH`, `DELETE /api/smart/:id`) and
  teaches each with yes and no marks on photos: the hidden tags `smartyes_<id>` and `smartno_<id>` (`smartYesTag`,
  `smartNoTag`; source `user`; never both, and neither means nobody has said; ids are never reused). Editors and owners
  define and mark (`POST /api/smart/:id/marks`). What it learns from is a SigLIP 2 image embedding of every photo (the
  runner's `embed` kind, photos marked for any smart tag first, `photo_embeddings`). Like any tag a mark goes when the
  photo's row is purged, and people delete what they mark, so a trigger first copies the mark and embedding into
  `smart_examples`, one per smart tag, which keeps them for good (no path, no picture). A marked photo is embedded also
  while in the bin or deleted, up to the purge (`markedEmbeds`), since marking and deleting go together. Marked videos, and
  photos purged before they were embedded, leave nothing there. Deleting a smart tag deletes its marks, examples, model and
  suggestions, never a photo.
  A smart tag only suggests: the app never applies a suggestion as a mark or a tag (only a person marks), and nothing ever
  deletes or bins a photo because of a mark or a score.
- The classifiers (`worker/smart.ts`), one per smart tag, are L2 logistic regression over those embeddings, run in the
  `Library` though the runner does the model work: it is linear arithmetic over vectors the `Library` already holds, it
  trains as soon as a person marks, and it works while the runner sleeps. Each learns from its marked photos (binned and
  deleted ones until their purge), its kept examples, and a fixed sample of photos unmarked for it (20 per yes example, 300
  to 2000) that together weigh as much as the yes examples do; there is no model under 5 of those. A change to a smart tag's
  marks trains it from the alarm 30 s after the last one (one smart tag per alarm), then one shared pass scores every
  embedding with the models that changed, 2000 per alarm; a photo embedded later is scored at once by every model. A
  training during a pass restarts it. Only suggestions are stored (`smart_scores`: probability 0.5 or more, the top 2000
  per smart tag, neither marked for it nor left out of lists), and a pass's replace the old when it ends. `smart=<id>:<view>`
  (`yes`, the default, `no`, `suggested`, or `likely`: answered Yes or suggested) is a filter on every list. It repeats,
  ANDed, up to ten, like `tag=`; only a single `suggested` in the request orders the photo list by score. Under a
  `suggested` or `likely` condition, from the request or the album's filter, a photo row names in `suggestedFor` the smart
  tags it is only a suggestion for. It may be part of an album's filter, and such an album is live: it follows the answers
  and the current suggestions. Deleting a smart tag leaves those albums as they are, matching only what was added by hand,
  and the confirmation names them. `GET /api/smart` (also `smart` in the status) says for each how many are marked, what
  its model was trained on and what it suggests; a photo's detail lists the smart tags it is marked or suggested for.
  Clutter (photos taken for a passing purpose) was the first and only classifier before there were smart tags:
  `moveClutter` turns its data into the smart tag "Clutter", which is like any other.
- In the client a smart tag is three activities that must never look alike. **Setting up** (`/smart/new`, "1 Name · 2
  Examples · 3 Review", then `/smart/:id/teach?setup=1`); **going through** it (`/smart/:id`, its suggestions, Yes and No
  views, `?view=yes|no`; a lightbox opened there is a review, with a fixed Yes / No bar and the Y and N keys); and
  **manual tagging** (Tag…, `#name`), which has nothing to do with them. `/smart` lists them, `/smart/:id/teach` is the
  library where a tap chooses a photo to answer for, `/smart/:id/edit` renames and deletes.
  Words: a person *tags* a photo by hand; a person *teaches* a smart tag and *reviews* its suggestions by *answering*
  Yes or No. An answer is never called a tag or a mark on screen, a smart tag is never `#name`, and smart tags are never in
  the tag picker, tag chips or tag suggestions.
  In ordinary browsing "+ Filter" has its own "Smart tags" section; a choice adds a squared violet chip, "with suggestions"
  (`likely`), and tapping the chip switches it to "answered Yes" (`yes`) and back. A tile that is only a suggestion carries a
  dashed sparkle badge (never on the smart tag's own page, where the view says it). The smart tag's page links there with
  "Search with this". An album's screen and the save form show its smart conditions (`SmartConditions`).
  Look: violet (`--smart`, `--smart-fill`, `--smart-tint` in `styles.css`) is for smart tags and nothing else, every smart
  tag's name has the sparkle before it (`SmartName`), and their chips are squared off where tags are pills. What a screen
  says about a smart tag comes from `smartState` (`client/smartState.ts`).
- A photo or video no thumbnail could be made of (mostly files that are not valid images) gets the hidden tag `no_thumbnail`
  (`NO_THUMBNAIL`, source `app`) from two triggers on `photos` (`worker/captions.ts`): on when the last stage that could make
  one fails for good, off when there is a thumbnail or new content; a retry leaves it on. Every list, the map and the folder
  counts leave these out (`Library.unlisted`) unless `excluded=1` or `tag=no_thumbnail` asks for them; one added to an album by
  hand shows there. The status screen counts them and links to them.
- Albums (`albums` table in the `Library`; the sketch lists them out of scope, this file wins) are household-wide: a name, a
  stored filter, an optional description and an optional chosen cover. The filter is the canonical query string of the lists'
  own conditions (`worker/albums.ts`, `to` exclusive as the API takes it, `smart=` with its view; never `album`, sort or
  paging). A filter naming a smart tag that does not exist is refused when saved. A simple album is one
  whose filter is exactly its own hidden tag `album_<id>`; any other is a filter album. Every album takes hand changes: its
  photos are (those its filter matches OR those with the hidden tag `album_<id>`) AND NOT those with the hidden tag
  `suppress_<id>`. Adding by hand drops `suppress_<id>` and adds `album_<id>`; removing drops `album_<id>` and, but for a simple
  album, adds `suppress_<id>`; deleting the album clears both. A photo added by hand shows even under a search exclude.
  `album=<id>` is one more filter on every list (photos, faces, map, people): the album's photos ANDed with the
  request's. An album shows oldest first (`order=asc`, which every list takes). Its cover is the chosen photo while that is
  shown and still in the album, else the album's oldest.

## Blinking eyes
After three minutes with no touch, key, scroll or pointer move, the people in the photos on screen blink now and then, as
people do, until the first sign of anyone (`src/client/blinkIdle.ts`; never with reduced motion or data saving on). Nothing of
it loads before that first time: then `blinkPage.ts` takes the photos in the window (`img[data-photo]`, the grid's tiles and
the lightbox's large picture), asks `GET /api/faces/boxes?photos=` where their faces are, and `blink.ts` runs MediaPipe's face
mesh on each face box, in the browser (15 MB of WebAssembly from the bundle, and a 3.7 MB model that `scripts/blink-model.mjs`
fetches into `public/blink/` at build time, checked by SHA-256), to find the lids. A face whose eyes are shut, covered, in deep
shadow or in profile is left alone. A blink is a small canvas over each eye on which the lid's skin is stretched down; between
blinks the canvases are empty. Typing `xyzzy` anywhere opens a debug panel
(`blinkDebug.ts`; again closes it) that loads all this at once, whatever the wait or the motion setting, keeps up as the page
scrolls, and has the harness's controls: blink now, rate, every eye held part shut, and the boxes and lids drawn over the photos.
`npm run blink` serves a harness (`harness/blink/`, its sample photos not tracked) that shows
every stage and runs the same code.

## TV slideshows
A packaged TV app (another repo, cross-origin, no cookie) shows a slideshow. It pairs by device code (`worker/tv.ts`): `POST
/api/tv/pair` gives a device code and a short user code; a signed-in user approves it at `/tv` on a phone; the TV polls
`POST /api/tv/token` and gets a bearer device token once (only its SHA-256 is stored, in the Directory's `tv_devices`, which
go with the user who approved them). A device token opens only the `/api/tv/*` reads and `GET /thumb/*`; every other route calls
`requireUser`, which reads the cookie alone. A request with an `Authorization` header is a device's and never falls back to the
cookie. The Worker answers CORS (`*`, no credentials) on `/api/tv/` and `/thumb/` only, and the Origin check skips only pair, token
and bearer requests. What is shown is a pure function of seed, interval, the source's photo ids and time
(`src/shared/schedule.ts`, a port of the TV app's `schedule.js`; the phone page uses it to show what is on screen).
A TV picks a *source*, an opaque id: `album:<id>`, `all` or `folder:<lower-case path>`. `Library.tvSources` lists them (albums
first, at the top) and `Library.tvPhotos` lists a source's photos by id.

## Lessons carried from podpipes
- Every external fetch has a size cap and a deadline.
- Sockets hibernate (`ctx.acceptWebSocket`); never poll a Durable Object.
- Unknown is NULL, never 0.
- Index what age-out and queue scans read.
- A busy Durable Object does not take new code at once: by default it waits up to five minutes to hibernate,
  while the Worker and client are already new. `wrangler.jsonc` sets `code_update_strategy` to `immediate`, and
  the Worker also tells an object on an older build to restart itself (`cloud/src/worker/build.ts`).
  `build` in `/api/status` shows which build the object is on.

## Code principles
Simplicity first. Private by default. Minimal interface. Finish the job: no TODO stubs.
Must work on an iPhone in Safari.
