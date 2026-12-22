# photos cloud

The Cloudflare half of photos: one Worker serving the Preact app and the JSON API, with two Durable Objects
(`Directory`: users, passkeys, sessions, invites; `Library`: the photo index and the Dropbox sync). See
`../CLAUDE.md` for the stack and `../Dropbox photo index design sketch.md` for the design.

## Local dev

```
npm install
cp .dev.vars.example .dev.vars   # RP_ID=localhost, ORIGIN=http://localhost:5173, secrets
npm run dev                      # http://localhost:5173
npm test                         # vitest in the Workers pool
npm run typecheck
npm run build
```

The first passkey registered on an empty instance becomes the owner; after that, registration needs an invite link
(created by an owner, single use, 7 days). Passkeys are bound to `RP_ID`, so local and production accounts are separate.

## Secrets

Set once with `wrangler secret put <NAME>` (locally, in `.dev.vars`). Without them the Dropbox link is off
(`/api/dropbox/connect` answers 501) and the rest works.

| Name | What |
| --- | --- |
| `TOKEN_KEY` | Any long random string (`openssl rand -base64 32`). AES-GCM key material for the stored Dropbox refresh token. Changing it unlinks Dropbox: link again. |
| `DROPBOX_APP_KEY` | The app key from the Dropbox app console. |
| `DROPBOX_APP_SECRET` | The app secret. Also verifies webhook signatures. |
| `RUNNER_TOKEN` | Any long random string. The home runner's bearer token for `/runner/*`; unset, those routes refuse everything. See `RUNNER.md`. |
| `WAKE_TOKEN` | Any long random string, not the runner's. The Raspberry Pi's bearer token for `GET /wake`; unset, `/wake` refuses everything. See "Waking the runner's machine". |
| `ANTHROPIC_API_KEY` | An Anthropic API key. Turns on captions (below); unset, the caption stage is off, the status screen says so, and nothing is ever sent to Anthropic. |

Vars `RP_ID` and `ORIGIN` are in `wrangler.jsonc` (`photos.frew.co`). Deploy is `npm run deploy`; the R2 bucket
`photos` must exist first.

The calls that need no sign-in are limited per address (`src/worker/limit.ts`), twice over. First the `ratelimits`
binding: nominally 60 a minute for `/api/auth/*` and as many for a TV's `POST /api/tv/pair` and `/api/tv/token`, answered
with 429 and `Retry-After`. Cloudflare counts these per machine and only roughly (tried from one address, some 600 calls
in a minute had about one in ten refused), so it only damps a flood. Then the Directory counts exactly what an address
*starts* without a session (`login/options`, `register/options`, a look at an invite, a pairing): ten in an hour, then 429
until the hour that began with the first is over. A sign-in from the address clears its count. Finishing calls (`verify`,
a TV's polling) and `/api/auth/status` are not counted. Besides that, an address may have five pairings waiting, of 50 in
all. An IPv6 caller is counted by its /64. Every other route refuses a request with
no credential before it reaches a Durable Object. The limits run in the Worker, so they protect the Directory, not the
request bill: a flood is still for Cloudflare's own protection or a rate limiting rule on the zone.

A deploy updates the Worker and the static client at once, but a busy Durable Object (the `Library` during a crawl) can
go on running the old build for many minutes. So each bundle carries its build time (`__BUILD_ID__`, a Vite `define`;
`src/worker/build.ts`), and the first request or cron run of every Worker isolate tells both objects its build with
`checkBuild` (one call per isolate per object, outside the request, not one per request). An object told of a
**newer** build than its own calls `ctx.abort()`, and the next call constructs it from the new code; an equal or older
build (a lagging isolate) does nothing, so there is no abort loop. The alarm lives in storage and is retried by the new
instance. In-flight requests of the old instance fail once. To confirm the switch after a deploy, load the site once and
read `build` in `/api/status` (signed in): it is the `Library` object's build time in ms and must be newer than the
previous deploy's (`date -r $((build/1000))` to read it). It usually switches within seconds of that first page load.

The deploy also carries the Linux runner's source, and with it the runner's update. `scripts/runner-source.mjs` (run by
the `pre` scripts of `build`, `deploy`, `dev`, `test` and `typecheck`; `npm run runner-source` by hand) packs what
`git ls-files runner` lists, less tests and testdata, into `src/worker/runner-source.bin` (gitignored, about 150 KiB) and
prints its SHA-256, the source id. The Worker bundles it as a data module (never under `dist/client`) and serves it to the
runner at `GET /runner/source`. After `npm run deploy` the Library wakes the sleeping Linux machine through the Pi when
its runner is on another id, and the runner rebuilds itself there: nothing else to do, no ssh. **Commit (or `git add`) new
runner files first**: only tracked files are packed (the script warns about the others). It says "the runner is out of
date" on the status screen until the new runner reports in, and "update failed: ..." (the build's last lines) if the
machine could not build; fix the source and deploy again. See `RUNNER.md`, "Updating itself". `runner/service/deploy-linux.sh`
stays as the bootstrap and manual path.

## Dropbox app console

Create an app at https://www.dropbox.com/developers/apps:

1. Scoped access, **Full Dropbox** (not App folder), so the whole account is listed.
2. Permissions tab: tick `files.metadata.read`, `files.content.read` and `files.content.write`, then Submit. (The
   authorize request names no scopes, so Dropbox grants whatever is ticked here; do this before linking.) The write
   permission is for one thing only: deleting a photo a user deleted here, an hour after they did (the deleted file
   stays in Dropbox's own deleted files). **An install linked before this must press Link Dropbox again** after
   ticking it; until then deletes wait in Recently deleted and the status screen says Dropbox needs write permission.
3. Settings tab, OAuth 2 redirect URIs: `https://photos.frew.co/api/dropbox/callback`, and for local dev
   `http://localhost:5173/api/dropbox/callback`.
4. Settings tab, Webhooks, webhook URI: `https://photos.frew.co/webhook/dropbox`. Dropbox verifies it with a GET
   `?challenge=` when you add it, so the Worker must already be deployed with `DROPBOX_APP_SECRET` set. (A local
   server is only reachable by Dropbox through a tunnel; the cron trigger covers local dev when run with `wrangler dev --test-scheduled`.)
5. Sign in as the owner, open Account, press Link Dropbox. The first crawl starts and shows on the status screen.

Syncing: a webhook, or the 15-minute cron trigger, asks the `Library` to sync. It lists one Dropbox page per Durable
Object alarm and saves the cursor after every page.

## Thumbnails, dates and the one alarm

The `Library` object has a single alarm. Each time it runs it does, in order: one Dropbox listing page (when a sync is
due), R2 clean-up, then thumbnail units (three lanes) and metadata units (three lanes), side by side, unit after unit, for up to about 20 seconds, then re-arms while anything is left. A
429 sets the next alarm to `Retry-After` for everything (the object never sleeps); other errors back off and, after five
in a row, stop until the next webhook, cron or retry. A webhook, the cron, a retry or a setting change arms the alarm
for now even when it is armed for later (a metadata retry, the caption cap's midnight); only a rate-limit or back-off wait
(`wait_until`) is left alone.

- Thumbnails: `files/get_thumbnail_batch` (content host), three photos per call, three calls at once (a 2048x1536 and a 640x480 JPEG each,
  by file id, `bestfit`), written to R2 as `thumbs/<dropbox id>/lg.jpg` and `sm.jpg`. A reply is capped at 6 MB (memory arithmetic in `library.ts`); a bigger
  one is retried one photo at a time. HEIC and RAW are tried too; files Dropbox cannot convert (and files over 20 MB, which
  are not asked about) become `unsupported` with the reason in `error`, other failures `failed`. Videos are `unsupported` until the runner's `video` work gives them a poster (then `done`).
  The Worker never resizes anything.
- Metadata: `files/get_metadata` with media info, sixteen files per unit, three at a time. Every source of a photo's date is
  stored beside the others, and `taken_at` / `taken_source` are derived from them (stored, because the timeline index reads
  them): `date_media_info` (Dropbox's `time_taken`), `date_exif_original`, `date_exif_digitized`, `date_exif_modified`
  (the camera's wall clock), `exif_offset` (`+02:00`, kept to work out true UTC later, not a date), `date_gps` (the GPS fix,
  true UTC), `date_filename`, and the existing `client_modified` and `server_modified`. For every photo (not video) the
  Worker reads the first 128 KB of the original with a ranged `files/download` and parses the EXIF of a JPEG, a bare TIFF
  (so most RAW), a PNG, or a HEIC/HEIF/AVIF (its `Exif` item, found through `meta`, `iinf` and `iloc`; when the item or
  the `meta` box lies past those 128 KB the reader says which bytes it wants and the Worker makes up to two more ranged
  reads of at most 1 MiB each). EXIF that cannot be read is no dates, never a failed photo. The runner also reports EXIF
  for files it renders; its values only fill what the Worker did not find.
  The order of the sources is the owner's: `sync_state` `date_order`, a list of `media_info, exif_original, exif_digitized,
  exif_modified, gps, filename, client_modified, modified` (the default, in that order; the file's modified time counts
  when plausible and not after the upload). `PUT /api/date-order` (owner, `{ order }`, sources left out follow in the
  default order) saves it and derives every dated photo again in one statement, with no call to Dropbox; `/api/status`
  has `dateOrder`, and `dates` counts photos by `taken_source`. A photo not yet through the metadata stage is undated
  (`unknown`). A rename sets `date_filename` again and re-derives. A re-run stores what Dropbox says now for media info
  and the file name, and keeps EXIF values it does not find again. Upgrading adds the columns, seeds them from
  `taken_source` (`exif` becomes `exif_original`) and queues every live row's metadata again.
  `GET /api/photos?sort=` orders by `taken` (the derived date, default), `added` (`server_modified`) or one source
  (`media_info`, `exif_original`, `exif_digitized`, `exif_modified`, `gps`, `filename`, `client_modified`; only photos that
  have it, each with its own index); `from` and `to` bound whatever the sort is on. `PhotoDetail.dates` lists every source.
  Media info Dropbox
  reports as `pending` is asked again 10, 20, 30 and 40 minutes later, then the best other source is used.
  Dropbox's `time_taken` is the camera's wall-clock time with a `Z`; the UI shows it without a zone shift.
- `/api/status` has `rates` (photos a minute over five minutes, average Dropbox call and R2 write time) for thumbnails and metadata, shown on the status screen.
- `GET /thumb/<dropbox id>/<version>/sm|lg` (session required; the photo list gives `dropboxId` and `thumbVersion`)
  streams `thumbs/<dropbox id>/<size>.jpg` from R2 without asking the Library, `Cache-Control: private, max-age=31536000,
  immutable`, ETag from the version, 404 if the object's stored version differs. `GET /api/photos/<id>/original`
  redirects to a fresh Dropbox temporary link (valid four hours), never cached.
- TV slideshow API (see `CLAUDE.md`): unauthenticated `POST /api/tv/pair {name?}` and `POST /api/tv/token {deviceCode}`; cookie
  routes `GET /api/tv/pairings/:code`, `POST .../approve|deny`, `GET /api/tv/devices`, `DELETE /api/tv/devices/:id`; device or
  cookie `GET /api/tv/sources[?parent=]`, `GET /api/tv/sources/:id/photos?cursor=` (5000 per page, by id), `GET /api/tv/photos/:id`
  and `GET /thumb/*`; device only `GET /api/tv/me` (with `now`, the server's clock in ms) and `PUT /api/tv/state`. A device token
  is `Authorization: Bearer`; these paths answer CORS `*` without credentials.
- One file Dropbox always errors on cannot stall the queue: a failing batch is retried photo by photo and the photo that
  fails alone is marked `failed` (same for metadata). If nothing succeeds the error backs off, and after five rounds the
  photos at the head of the queue are marked `failed` so the rest go on.
- Failed thumbnails and metadata are listed on the status screen; an editor or owner can put them back with
  `POST /api/status/retry`.
- What ends with no thumbnail (Dropbox failed, or the runner's render or video work did) gets the hidden tag `no_thumbnail`
  and is left out of every list; `/?tag=no_thumbnail&excluded=1` (linked from the status screen) shows them all.
- No setup beyond the existing bucket: the scopes `files.metadata.read` and `files.content.read` already cover these calls.
  A Library created by the listing-only version is upgraded when the object starts (columns, indexes, pending videos
  set to `unsupported`, a crawl in progress continues); test/upgrade.test.ts runs that path.

## Faces and people (the runner)

Model work is done by a home runner that dials out: see `RUNNER.md` for the whole protocol (`/runner/rpc`, the
`/runner/ws` WebSocket, thumbnail and crop uploads). The Library keeps the queue in the `photos` columns (`render_*`,
`face_*`: state, tries, a not-before time that is a lease or a retry wait, error), `people`, `faces` (with the 512 float32
embedding), `face_rejections`. A Library made before faces existed gets the columns, tables and indexes when it starts;
test/upgrade.test.ts runs that path. `GET /api/people` (with any of `prefix`, `from`, `to`, `people`, `q`, `person`: only the people on those photos, counted there), `GET /api/people/{id}`, `PATCH /api/people/{id}`, `POST /api/people/{id}/merge`,
`PATCH /api/people/{id}` also takes `{coverFaceId}` (a live face of the person, else 400; it becomes a face a user placed and the picture stays while it is live and theirs), `GET /api/people/{id}/pictures` (editors: `{cover, faces, fromRunner}`, the runner's typical faces that are still the person's, or their sharpest ones with `fromRunner: false`), the runner's `Representatives` call stores those lists (`people.representatives`, `people.core_faces`, and `people.cover_chosen`),
`GET /api/faces` (the faces on the photos a filter keeps, in the photos' order, paged by cursor; `person` or `people` narrow it to their faces), `PATCH /api/faces[/{id}]` (editor or owner), `GET /face/<id>` (crops), `GET /api/photos?people=1,2&mode=all|any`. Photos, faces and people share one filter: `prefix`, `from`, `to`, `sort`, `people`, `mode`, `person` (one person who must be on the photo), `q` and `in=caption|tags|path` (which text `q` is looked for in).
Merging (code in `src/worker/merging.ts`; the runner's side is in `RUNNER.md`, "Similar people and merging"). The runner
computes how alike people are and the Worker stores and serves it: `person_similarity` (pairs of people, a score and
representative faces, replaced a generation at a time), `person_different` ("these are different people", by a user,
carried through merges), `change_log` (merges, the runner's and users', and rebuilds: what Undo takes back, kept 30 days, one row per source or person, the faces as JSON text). Editors and the owner get `GET /api/people/{id}/similar`,
`GET /api/merge-suggestions` (named people first, then by score, paged), `POST /api/people/{id}/different` (`{other}`),
`GET /api/changes` (`{enabled, changes}`: the latest 20 not undone, newest first) and `POST /api/changes/{id}/undo` (once; editors; returns `{person}`). `POST /api/people/{id}/merge` returns `{person, entries}` and the rebuild routes return `entries` too: the ids to undo; `GET /api/people/mixed` (people with two or more faces in each of
at least 3 photos and 2% of theirs, most first) and `POST /api/people/{id}/rebuild` or `POST /api/people/rebuild` (`{ids}`, at most 200):
a rebuild releases the faces nobody placed so the runner sorts them again, keeps the faces a user placed, and never deletes a named person (with no placed face it keeps the runner's `core` faces that are still its, up to 5, else its cover face, as seeds); an unnamed person left with none is deleted. People who share many photos are "together": never merged automatically or suggested. The owner switches automatic merging with
`PUT /api/auto-merge` (`{enabled}`, on by default). The client has a "Possibly the same person" strip on a person, a
review queue at `/people/review`, a "Recent changes" list with Undo on the People screen, and an Undo notice after a merge or rebuild. Pickers that
choose a person to merge or move faces to put the most alike first (a face is placed by how alike its current person is).
Upgrading a live Library adds tables, indexes and one `faces.model` column, and moves `auto_merges` into `change_log`; test/upgrade.test.ts runs it over git
HEAD's schema with data.
The alarm's work loop: after the sync and clean-up steps it runs thumbnail and metadata units concurrently (three thumbnail
lanes and three metadata lanes) until `workBudgetMs` (20 s) is spent, nothing is left or a step fails.

## Waking the runner's machine

The runner's machine suspends when idle, and nothing outside the LAN can reach it. An always-on Raspberry Pi on the LAN
(`../service/pi/`, the same script podpipes uses) holds one WebSocket to `GET /wake` and sends a Wake-on-LAN packet
for each `{"wake": true, "reason": "..."}` the Library pushes. The header is `Authorization: Bearer <WAKE_TOKEN>`
(constant-time compare, unset refuses all, no session or Origin check, in `run_worker_first`); it opens nothing else.
Without an upgrade `/wake` answers `{wake, reason}` once as JSON, which is a handy check.

`Library.wakeWanted` says yes only when the runner is not there and `Work.readyWork` finds something a `Claim` would
hand out now (a render, a faces photo, a due reassign pass; work with `next_at` still ahead does not count). The runner
is there while its socket has been heard from within 45 s (its opening or a ping: three of its 15 s pings, since a
suspended machine does not close its socket), a `/runner/wait` is held, or a report is under 30 s old.
The Pi's socket is tagged `waker`, replaces an older one (1000, `replaced`), answers `ping` without waking the object and
is never read as a runner (nor the runner's as a Pi). `pushWake` sends only a yes, and only to a waker heard from within
45 s, so nothing is read when none is connected: when the socket opens, when work for the runner appears
(`nudgeRunner`), when a runner socket closes, and at the end of every alarm. While a waker is connected and work could be
claimed, the one alarm also comes in a minute (`wakeCheckAt`): it pushes again until the runner shows up, and notices a
runner that vanished without closing its socket. With work only due later it is armed for when it falls due; with no
waker or nothing waiting it is not armed at all. Such an early look (`look_at`) leaves a Dropbox wait (`wait_until`) alone.
`/api/status` has `waker: {connected, wanted, reason}`, shown under Runner on the status screen. Tests are in
test/wake.test.ts.

## Captions and text search

Each photo with a thumbnail gets a caption (one or two plain sentences on what is visibly there, no names) and 5 to 15
lowercase tags from Claude Haiku 5.5 (`claude-haiku-5-5`). The Worker does it, not the runner, so new photos are captioned
while the home machine sleeps, and **the 640 px thumbnail of every photo is sent to Anthropic**. Set the secret before
deploying (`wrangler secret put ANTHROPIC_API_KEY`); `src/worker/captions.ts` is the whole stage.

- **Batches.** Requests go through the Message Batches API at half price (usually done in under an hour, at most 24). The
  `sm` JPEG from R2 is sent as a base64 image block with `output_config: {effort: "low", format: <JSON schema>}` (thinking
  is on by default on this model; low effort keeps it small) and `max_tokens` 1024. A batch is at most **100 photos and
  12 MB of base64**: the API allows 256 MB, but the Worker holds the images, the request JSON and its encoding at once in
  128 MB, and a 640 px JPEG is 30 to 100 KB, so a batch is normally 5 to 13 MB. A batch is sent when 100 photos are ready or
  when the first ready one has waited **10 minutes** (so a new photo waits at most ten minutes plus the batch's own time).
  Up to 10 batches are open at once. The `caption_batches` and `caption_batch_photos` tables record each batch and its
  photos; a photo in an open batch is never sent again, and a restart mid-batch loses nothing (a request that died
  with the object, before Anthropic answered, is put back, and could rarely cost one batch twice).
- **Polling.** The one alarm looks at open batches every **2 minutes** (and arms itself for that, not in a loop), then streams the
  results of an ended batch and applies them one by one, in any order, by `custom_id` (the photo id). Per result:
  `succeeded` with `end_turn` is stored; `refusal` fails the photo for good; `max_tokens` (truncated), an answer that
  is not a caption, or an `errored` result other than `invalid_request_error` are failures that retry after 1, 5, 25
  and 125 minutes and then stay failed (`invalid_request_error` is failed at once); `expired` and `canceled` were never
  processed, so the photo goes in the next batch with no try counted. A failed photo is listed on the status screen
  and put back by Retry failed (editor or owner). A changed `content_hash` clears the caption and tags and captions the
  photo again; a result for the old content is thrown away.
- **API trouble** (a bad or revoked key, rate limits, 5xx, no network) is the stage's, not the photos': it backs off
  (1 minute doubling to 30; a refused key waits 30 minutes; a 429's `Retry-After` is honoured) and the status screen shows
  the error. A batch Anthropic refuses as invalid (400, 413, 422) is halved until the bad photo is alone, and that photo is failed.
- **Spend.** Tokens of every answer that came back are summed (`caption_usage`, per UTC day). The status screen shows
  them, the average per photo and an estimated cost at the batch price: Haiku 5.5 is $0.10 per million input tokens and
  $0.50 per million output, half that in a batch (`INPUT_USD_PER_MTOK`, `OUTPUT_USD_PER_MTOK`, `BATCH_DISCOUNT`). A 640 x 480
  photo is 23 x 18 = 414 image tokens (28 px patches), so with the prompt about 600 tokens in and about 100 to 150 out: roughly
  $0.00006 a photo at the batch price, about $6 for 100,000. Measure it on the first batches.
- **The cap.** At most 60,000 photos per UTC day are sent (`CAP_DEFAULT`); the owner changes it on the status screen
  (`PUT /api/captions/cap {perDay}`; 0 pauses). When it is reached nothing more is sent until the next UTC day and the status screen says so.

Search is SQLite FTS5 in the `Library` object (`photo_text`: caption, tags, and the whole path, so folders and the file
name too), kept in step by triggers on `photos`: the caption stage, a rename, a delete and a purge all update it. A
Library from before it existed has it filled in by the alarm, a few thousand rows at a time. `GET /api/photos?q=beach dog`
keeps photos that have every word (the last word also as a prefix), newest first, combined with `people`, `from`/`to`,
`prefix` and `cursor`. The words are quoted one by one, so nothing typed is search syntax; a `q` with no letter or digit in
it finds nothing, and one over 200 characters is a 400. There is no relevance ranking. `GET /api/photos/{id}` returns `caption` and `tags`.
The timeline has the search box (the query is in the URL as `q`), and the lightbox shows the caption and tags, which search when tapped.

The runner makes a SigLIP 2 image embedding of every photo (the `embed` kind in `work.ts`, stored in `photo_embeddings`;
a marked photo's is kept in `smart_examples` when the photo is purged). What the smart tags suggest is made from them in
the `Library` (`worker/smart.ts`, see `../CLAUDE.md`). Image-embedding search would be a vector ranking over them beside this
text filter; nothing for it is built here.
