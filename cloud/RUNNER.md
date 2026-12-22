# The runner protocol

The runner is a process on a home machine that does the model work: it renders thumbnails for files Dropbox cannot
convert, finds faces and embeds them, and decides which person a face belongs to. It keeps no store of its own. The
Worker's `Library` object owns every state machine; the runner claims work, does it, and says what it found.
This file is everything the runner's author needs. Anything not in it is not part of the protocol.

The runner only dials out. Two transports carry the same calls:

| | |
| --- | --- |
| `POST /runner/rpc` | One call per request. |
| `GET /runner/ws` | A WebSocket for the same calls, which also lets the Worker push `{"wake":true}`. Use this one; keep the HTTP form for tools and tests. |
| `GET /runner/wait` | The fallback while the socket is down: a long poll, held up to 25 s, that answers `200 {"wake": true}` at once when work you could claim is pending, else `{"wake": false}` when the 25 s pass. On `true`, `Claim`; on either, poll again, but never sooner than a second after a quick answer. A held wait counts as the runner being online. Give the request a deadline past 25 s (40 s). An older Worker answers 404: back off, up to a minute. |

Bytes (thumbnails, crops) never travel in a call: they go over plain HTTP routes below.

## Authentication

Every `/runner/*` request carries `Authorization: Bearer <RUNNER_TOKEN>`, the Worker secret of that name (set with
`wrangler secret put RUNNER_TOKEN`). It is compared in constant time. With the secret unset **every** `/runner/*` route
answers 401, so does a wrong or missing token, and a session cookie never counts. The token opens nothing under
`/api/*`, `/thumb/*` or `/face/*`. Unauthenticated answers are `401 {"error":"unauthorized"}`.

## Calls

Request: `{"method": "Claim", "args": {...}}`. `args` is a JSON object (omit it for none) whose fields are named in the
tables below; unknown fields are ignored.

Reply, always HTTP 200 once authenticated (also for a body that is not JSON):

```json
{"result": {...}}
{"error": {"code": "conflict", "message": "photo 12 has been claimed again (attempt 2)"}}
```

| code | meaning | what to do |
| --- | --- | --- |
| `invalid` | An argument is missing, the wrong type or out of range; or an upload the call needs is not there yet. | A bug in the runner; the message says which field. |
| `not_found` | The thing does not exist (a photo, a Dropbox file that is gone). | Drop it. |
| `conflict` | The result is stale: the photo was claimed again, its content changed, or it is no longer waiting for this work. | Throw the result away; do not retry. |
| `unavailable` | Dropbox is rate limiting or unreachable (`OriginalLink`). | Try again later. |
| `internal` | The Worker failed. | Try again with a delay. |

Over the WebSocket the frame is `{"id": 7, "method": "Claim", "args": {...}}` and the answer is
`{"id": 7, "result": {...}}` or `{"id": 7, "error": {...}}`; calls may overlap and are matched by `id` (a number). A frame
of any other shape is answered `{"error": {"code": "invalid", ...}}`, with the `id` if it had one. The request body of
`/runner/rpc` is limited to 4 MiB (the largest legitimate call, the faces of one photo, is about 0.6 MiB).

### The WebSocket

- Send the text `ping` every 15 seconds. The Worker answers `pong` without waking the object, so an idle socket costs
  nothing. The runner is shown **online** while its socket has had a ping (or its opening) within 45 seconds. Every other
  frame you send is a billed request at 1/20 of a call, so do not chatter.
- The Worker sends `{"source":"<id>"}`, the runner source it carries, when it has just started (see "Updating
  itself"), and otherwise only `{"wake":true}`, when work you could do may have appeared (a render finished and so made faces
  claimable, a thumbnail Dropbox could not make, a user's correction, a retry from the status screen, `RequeueFaces`).
  Answer it with `Claim`. Wakes are cheap and may be spurious. They are not repeated for work already there.
- A new runner socket closes the old one (close code 1000, reason `replaced`): a machine back from suspension leaves a
  dead socket behind. Reconnect with backoff (1 s doubling to a minute), and `Claim` once after every connect.
- A machine that suspends is woken by a Raspberry Pi on its LAN, not by the runner: the Worker tells the Pi (`GET /wake`,
  its own `WAKE_TOKEN`; see `README.md`, "Waking the runner's machine") when the runner is not online (no ping, wait or
  report within 45 s) and a `Claim` would get something now. Keep pinging every 15 s while awake: three missed pings and
  the Worker takes the runner for gone, and wakes the machine again if work is waiting.
- Never poll `Claim` on a timer. After an empty `Claim`, sleep until a wake or `next_at`.

## Work: `Claim`, `Finish`, `Fail`

Per-photo work is not a row per job. A photo is in a kind's queue when it is in the right state, and it is leased to the
runner when claimed. Kinds:

| kind | in the queue when | the runner does |
| --- | --- | --- |
| `render` | the photo is an image whose Dropbox thumbnail is `unsupported` (HEIC, RAW, over 20 MB, ...) | downloads the original, uploads `lg` and `sm` JPEGs, may report EXIF |
| `video` | the file is a video (`mov`, `mp4`, `m4v`, `avi`) and its video work is `pending` | reads the original over its temporary link (ffmpeg seeks with Range, no whole download), uploads the poster as `lg` and `sm` JPEGs and a hover clip, reports length, size, recording time and location. Only a runner with ffmpeg asks for it |
| `locate` | the file is a video whose video work is `done` and whose location was queued to be read: the videos indexed before the runner read locations, when they had no position | reads only the tags of the original over its temporary link (ffprobe), uploads nothing, reports the location if there is one. Only a runner with ffprobe asks for it; a runner that does not know `locate` never asks, and is unaffected |
| `faces` | the photo has a thumbnail (`done`) and its faces are `pending` | reads the `lg` thumbnail, detects and embeds faces, uploads crops |
| `embed` | the photo has a thumbnail (`done`) and its embedding is `pending`; those a person marked as clutter or not are handed out first | reads the `sm` thumbnail (`lg` when `sm` is too small for the model) and embeds it. Only a runner that has the model asks for it, and it wakes the machine only if the last `Report` named it |
| `reassign` | not a photo: library-wide, wanted after users correct faces | recomputes automatic assignments over everything it holds (below) |

Another kind would be one more entry of the same shape. Captions are not the runner's: the Worker makes them (see `README.md`).

### `Claim`

Args: `kinds` (array of `render`, `video`, `locate`, `faces`, `embed`, `reassign`; a runner without ffmpeg leaves `video` and `locate` out; required, in the order you want them filled), `limit` (1 to 100,
default 1: the total across kinds), `lease_s` (60 to 3600, default 600).

Result: `{"items": [...], "next_at": 1767225600000 | null, "reassign_ready": false, "auto_merge": true, "source": "<id>"}`.

`reassign_ready` is true when a `reassign` claim would be answered with the pass right now (a correction is waiting, its
quiet period is over, and nobody holds it): the cheap way to learn it without claiming. `auto_merge` is the owner's switch
for automatic merging (see `ProposeMerges`); when false, do not propose. Both come on every `Claim` (whatever its `kinds`)
and on every `Report`, so no call of their own is needed; `next_at` still says when time alone will make a pass ready.
`source` is the id of the runner source this Worker carries (see "Updating itself"); a runner that does not update itself
ignores it.

While the Dropbox link is stopped (revoked, until the owner links again) nothing can be read from Dropbox, so `Claim` answers
`{"items": [], "next_at": null}` whatever the kinds; claiming resumes, with a wake, once the link is restored.

Each item is leased for `lease_s` seconds. Claim only what you can finish within the lease; a photo whose lease runs out
without a result is handed out again, with the attempt number one higher. `next_at` is the time (ms since the epoch) at
which, with nobody doing anything, something more becomes claimable (a lease runs out, a retry wait ends, the quiet
period before a reassign pass ends); `null` when nothing is waiting for time. Sleep until then or the next wake.

```json
{"kind": "render", "photo_id": 12, "dropbox_id": "id:AbC", "path": "/Camera/IMG_1.HEIC", "size": 3145728,
 "version": "9f2c...", "attempt": 1, "lease_until": 1767225600000}
{"kind": "video", "photo_id": 14, "dropbox_id": "id:GhI", "path": "/Camera/MOV_1.mov", "size": 52428800,
 "version": "5b10...", "attempt": 1, "lease_until": 1767225600000}
{"kind": "locate", "photo_id": 15, "dropbox_id": "id:JkL", "path": "/Camera/MOV_2.mov", "size": 52428800,
 "version": "c3d4...", "attempt": 1, "lease_until": 1767225600000}
{"kind": "faces", "photo_id": 13, "dropbox_id": "id:DeF", "width": 4032, "height": 3024,
 "version": "77aa...", "attempt": 1, "lease_until": 1767225600000}
{"kind": "embed", "photo_id": 13, "dropbox_id": "id:DeF", "width": 4032, "height": 3024,
 "version": "77aa...", "attempt": 1, "lease_until": 1767225600000}
{"kind": "reassign", "attempt": 1, "lease_until": 1767225600000}
```

`version` names the content (a hash). Every later call about the photo must repeat `photo_id`, `attempt` and `version`;
if the file has changed, or the photo was claimed again, the answer is `conflict` and the result is discarded.
`width` and `height` may be `null`.

A photo that was leased five times without ever getting a result or a `Fail` is marked failed.

### `Release` and `Extend`

Both take `items`, a list of at most 100 claims named as in `Finish`: `{"kind": "render" | "video" | "locate" | "faces" | "embed", "photo_id": 12,
"attempt": 1, "version": "9f2c..."}` or `{"kind": "reassign", "attempt": 1}`. A claim that is no longer the current one
(claimed again, the file changed, finished, no longer in the queue) is **not** an error of the call: it is listed in
`stale` as `{"index": 2, "message": "..."}` (index into `items`) and the others are applied. A call whose `items` is empty
or whose entries are malformed (a missing field, an unknown kind) is `invalid` and changes nothing.

`Release` gives claimed items back, as at shutdown: they can be claimed again at once, and the claim is not counted as a
try (`attempt` goes back by one, so the next claim of the item has the same `attempt`: after a `Release` do not use that
claim again, it would match the next one). Result: `{"released": 2, "stale": []}`. A released `reassign` keeps the quiet period that
corrections made since you claimed it have set.

`Extend` moves the lease of items you are still working on to `lease_s` seconds from now (60 to 3600, default 600), never
earlier than it was. Result: `{"extended": [{"index": 0, "lease_until": 1767225600000}], "stale": []}`. A `reassign`'s lease is
its own, apart from the quiet period of corrections: it is extended whether or not corrections were made since the claim,
and a correction during the pass does not hand the pass to another claimer. The pass is claimable once both have ended.

### `Fail`

Args: `kind`, `photo_id`, `attempt`, `version`, `error` (string, kept to 300 characters), `permanent` (bool, optional); for
`reassign`: `kind`, `attempt`, `error`.

Result: `{"state": "pending", "retry_at": 1767225600000}` or `{"state": "failed", "retry_at": null}`.

A failure counts the try and puts the photo back for a later try: after the 1st, 2nd, 3rd and 4th failure it waits 1, 5, 25
and 125 minutes. The 5th failure, or `permanent: true` (the file is not an image, say), leaves it `failed`: it stays so,
listed with its error on the status screen, until an editor or owner presses Retry (which resets the tries). A failed
`reassign` waits the same way, capped at an hour, and is never given up.

### `Finish` for `video`

Upload the poster as both JPEGs (`PUT /runner/thumb/<id>/lg` and `sm`, as for `render`) and, if you made one, the clip
(`PUT /runner/preview/<id>`), then call `Finish` with `kind: "video"`, `photo_id`, `attempt`, `version` and:

| field | |
| --- | --- |
| `width`, `height` | Required. Pixels of the video **as displayed** (rotation applied). |
| `duration` | Optional. Seconds. Unknown is left out, never 0. |
| `preview` | Optional boolean. True when the clip was uploaded for this `version` (checked; else `invalid`). False or missing removes any clip of an earlier version of the file. |
| `recorded`, `recorded_offset` | Optional. The recording time as `YYYY-MM-DDTHH:MM:SS`. With `recorded_offset` (`+HH:MM`) it is the camera's wall clock in that zone and ranks as an EXIF original date (stored in `date_exif_original` and `exif_offset`, only filling an empty one). Without it it is true UTC and is kept as the GPS time (`date_gps`). Between 1990 and tomorrow. |
| `lat`, `lon` | Optional, both together: the location from the container's tags (ISO 6709), decimal degrees (-90 to 90, -180 to 180). Left out when unknown; 0,0 counts as unknown. Stored only when the video has no position yet (Dropbox's media info or a person may have given one). |

On success the video's thumbnail is `done` (the grid and lightbox show the poster), `duration` and `preview` are set and the
date is derived again. A file ffmpeg cannot read is a `Fail` like any other: it is tried five times and then stays failed (the
tile keeps the plain video badge). A video is never claimed while in the bin.

### `Finish` for `locate`

Call `Finish` with `kind: "locate"`, `photo_id`, `attempt`, `version` and, when the file's tags give one, `lat` and `lon` (as
for `video`). A video with no location tag is finished with neither: it is done, and nothing is stored. A position is stored
only when the video has none. Nothing is uploaded. A file gone from Dropbox is a permanent `Fail`, as for `video`.

### `Finish` for `render`

First upload both JPEGs (see Bytes), then call `Finish` with `kind: "render"`, `photo_id`, `attempt`, `version` and,
optionally, what you read from the file:

| field | |
| --- | --- |
| `exif_original`, `exif_digitized`, `exif_modified` | Optional. DateTimeOriginal, DateTimeDigitized and DateTime (IFD0) of the file's EXIF: the camera's local wall-clock time, `YYYY-MM-DDTHH:MM:SS` (a `Z` or a fraction is tolerated, an offset is refused), as Dropbox's `time_taken` is. Between 1990 and tomorrow. |
| `exif_offset` | Optional. The zone the camera says it was in, `+HH:MM`: OffsetTimeOriginal, else OffsetTimeDigitized, else OffsetTime. Not a date; kept so true UTC can be worked out later. |
| `gps_time` | Optional. The GPS fix's time (GPSDateStamp and GPSTimeStamp), true UTC, `YYYY-MM-DDTHH:MM:SSZ`. Between 1990 and tomorrow. |
| `lat`, `lon` | Degrees; both or neither. 0,0 is taken as no fix. |
| `width`, `height` | Pixels of the picture **as displayed** (orientation applied). Both or neither. |

The call fails with `invalid` if either thumbnail is not in place for this `version`. On success the photo's thumbnail is
`done`, so it shows in the grid at once and its faces become claimable.

Each date you send is stored beside the other sources of the photo's date (`date_exif_original`, `date_exif_digitized`,
`date_exif_modified`, `exif_offset`, `date_gps`) and only fills an empty one: what the Worker read from the file's first bytes
stays. A value that is malformed or implausible fails the call with `invalid`. `taken_at` is no longer an argument (one sent
is ignored): the photo's date is derived by the Worker from every source it has, in the owner's order (default: Dropbox
`media_info`, EXIF original, digitized, modified, GPS, a date in the file name, the file's modified time, the upload time),
so a date you send can win or lose against a Dropbox one as the owner chooses, and sending one re-derives the photo even
before its metadata stage has run. The Worker itself reads the EXIF in the first 128 KB of every photo (JPEG, TIFF, PNG, HEIC), so these matter for the
files it could not read that way.

`lat`, `lon`, `width` and `height` only fill what is empty (Dropbox's own values win).

Render the two sizes with orientation applied and the colour profile converted to sRGB: `lg` is 2048 px on the long edge
and `sm` 640 px (never upscale a smaller original), JPEG.

### `Finish` for `faces`: `StoreFaces`, crops, `Finish`

1. Download `GET /runner/thumb/<dropbox_id>/lg` (orientation is already applied; coordinates below are fractions of this
   image, so they are also fractions of the displayed photo).
2. `StoreFaces` with `photo_id`, `attempt`, `version`, `model` (name and version of the model that produced these, such as
   `buffalo_l@1`, at most 100 characters) and `faces`, a list of at most 200:

```json
{"box": {"x": 0.12, "y": 0.2, "w": 0.18, "h": 0.25}, "det_score": 0.93, "embedding": "<base64>"}
```

   `box` is the top-left corner and size, each between 0 and 1, not extending past the image. `det_score` is 0 to 1. The
   runner applies the library's own cut (the sketch: score under 0.6, or a short side under 40 px, is dropped) before
   sending; the Worker only validates. `embedding` is **512 float32, little-endian, L2-normalized, as standard base64**
   (2048 bytes, 2732 characters). The Worker refuses anything of another length, a NaN or infinity, or a norm outside
   1 +/- 0.02. An empty `faces` list is a result (a photo without faces).

   Result: `{"faces": [{"id": 501, "person_id": null, "assigned_by": null}, ...]}`, in the order sent. `person_id` and
   `assigned_by` (`"user"`) are set when this face took over a decision a user had made about an overlapping face of an
   earlier run (below); put them in the in-memory index like any face. Face ids are never reused.
3. For each returned id, `PUT /runner/face/<id>` with the crop (see Bytes).
4. `Finish` with `kind: "faces"`, `photo_id`, `attempt`, `version`, `model`. It fails with `invalid`, naming the face, if a
   crop is missing. On success the photo's `face_state` is `done` and `face_model` the model. A crash between 2 and 4 loses
   nothing: the lease runs out, the photo is claimed again and `StoreFaces` replaces the half-stored faces.

**Re-running a photo.** `StoreFaces` replaces whatever faces the photo had (a re-run with a new model, a retry, or a
changed file). A new face takes over an old face's *user* decision, a person or "not this person" with its rejections, when
the boxes overlap: intersection over union at least **0.4**, matched greedily by largest overlap, each old face used once.
Automatic assignments are not carried over (their embeddings are gone); assign the new faces again. An old user-assigned
face with no overlapping new face loses its assignment.

**Changing models.** Embeddings of different models are not comparable. `RequeueFaces` with `{"model": "buffalo_l@2"}`
puts every photo whose faces were found by another model back in the `faces` queue (`{"requeued": 1234}`), and wakes you.
Call it at startup if the runner's model changed; it is a no-op otherwise.

### `Finish` for `embed`

Call `Finish` with `kind: "embed"`, `photo_id`, `attempt`, `version`, `model` (name and version, at most 100 characters)
and `embedding`: **768 float32, little-endian, L2-normalized, as standard base64** (3072 bytes, 4096 characters), checked
as a face's is (length, no NaN or infinity, norm 1 +/- 0.02). The embedding and the `done` state are written together. A
file with new content loses its embedding and is queued again.

### `Finish` for `reassign`

Args: `kind: "reassign"`, `attempt`. Marks the pass done unless users corrected something since you claimed it (then it
stays wanted). See `Assign` and `Clusters`.

## `OriginalLink`

Args: `{"photo_id": 12}`. Result: `{"url": "https://..."}`, a Dropbox temporary link valid about four hours; download the
original with a plain GET (give it a deadline and a size cap). Errors: `not_found` (the file is gone from Dropbox; `Fail`
it with `permanent`), `unavailable` (Dropbox is rate limiting; wait).

## Bytes

| Route | |
| --- | --- |
| `GET /runner/source` | The runner's source as a `.tar.gz` (see "Updating itself"); `X-Source-Id` is its SHA-256. |
| `GET /runner/thumb/<dropbox_id>/<sm\|lg>` | The stored thumbnail, `image/jpeg`; 404 if none. `<dropbox_id>` is the id as it came in the claim, `id:...`. |
| `PUT /runner/thumb/<dropbox_id>/<sm\|lg>?version=<version>` | Stores a rendered thumbnail. Body is the JPEG. Only while the photo is claimed for `render` (or the video for `video`) and `version` is its current one (else 409). `lg` at most 8 MiB, `sm` 2 MiB (413). |
| `PUT /runner/preview/<dropbox_id>?version=<version>` | Stores the hover clip of a video claimed for `video`: an MP4 (`ftyp` box first), at most 4 MiB (413), `thumbs/<id>/preview.mp4`. Else 409 (not waiting, or other content) or 400. Users get it at `GET /thumb/<id>/<version>/preview`, with Range. |
| `PUT /runner/face/<face_id>` | Stores a face crop (about 160 px square, JPEG, at most 256 KiB), for a face `StoreFaces` returned (else 404). Stored as `faces/<face_id>.jpg`. |

A PUT body must start with the JPEG magic `FF D8 FF` (else 400). Answers are `{"ok": true}`. Face crops are shown to
users at `/face/<face_id>`.

## The embedding index: `PullFaces`

The runner holds every face's embedding in memory to find nearest neighbours and cluster. It builds that index with
`PullFaces`, and keeps it current with the same call.

Args: `since` (watermark; `""` for everything), `limit` (1 to 1000, default 500), `embeddings` (default true).
Result: `{"faces": [...], "next": "<watermark>", "more": true | false}`.

Faces come oldest change first. Pass `next` as the next `since` until `more` is false; afterwards keep the watermark and
ask again whenever you want to learn of changes (after a wake, or before a reassign pass). A face that changed (a user
moved it, rejected it, a merge, an assignment of yours, a re-run) is sent again in full; the watermark is opaque, store
nothing but the string. A face entry:

```json
{"id": 501, "photo_id": 13, "person_id": 7, "assigned_by": "user", "model": "buffalo_l@1", "taken_at": "2019-07-04T12:34:56Z", "taken_source": "exif_original", "rejected": [4, 9], "embedding": "<base64>"}
{"id": 502, "gone": true}
```

`person_id` is null when unassigned; `assigned_by` is `"auto"`, `"user"` or null (null with a `person_id` never happens; a
face the user said is not its person has `person_id` null, `assigned_by` `"user"` and the person in `rejected`).
`model` is the name+version the runner gave to `StoreFaces` for the photo this face was found in (so after a model change,
faces of the old and new model can be told apart while the queue drains); a face stored before the Worker kept it carries
its photo's `face_model`, and `null` only if the photo has none. `taken_at` and `taken_source` are the photo's date as the
Worker holds it (`null` for both when the photo has none; never 0 or ""): `taken_at` is an ISO-8601 UTC-style stamp such as
`2019-07-04T12:34:56Z` (cameras store local time, so for EXIF sources the `Z` only says there is no offset) and `taken_source` is
where it came from: `media_info`, `exif_original`, `exif_digitized`, `exif_modified`, `gps`, `filename`, `client_modified` (the
file's modified time on the uploading device) or `modified` (the upload time). The sources that come from the picture itself are the
first six; the last two say when a file was copied or uploaded, not when the shot was taken. When a photo's date changes (new
metadata, a rename, or the owner changing the order of the date sources) all its live faces get a new `rev` and so come again in
full; one whose date stays the same does not. Faces that existed before the fields did are not re-sent by the Worker: a runner
that wants their dates pulls from `since: ""` once. `rejected` lists the people the user said it is not. `gone` marks a face that was replaced or whose photo left the
index: drop it. Gone markers are kept seven days, so a runner away longer should start again from `since: ""`.
With `embeddings: false` the field is left out (use it for incremental pulls: you already hold the vectors, because you
produced them; you need them again only after a restart).

Sizes: one face is 2048 bytes of embedding, 2732 as base64 and about 2.9 KB as JSON. A page of 500 is about 1.5 MB of
JSON (the object holds roughly three copies of it at once), 1000 about 3 MB, far inside the Worker's 128 MB. A library of
120,000 faces is 240 pages of 500 (about 350 MB over the wire once, on each restart). Pages are read by an index in
(change, id) order and cost the same however far in you are.

## Deciding who a face is: `Assign`, `Clusters`

The runner computes, the Worker applies under the rules. Nothing the runner sends can override a person.

**`Assign`**: args `{"assignments": [{"face_id": 501, "person_id": 7, "score": 0.62}, ...]}` (at most 1000; `score` is the
cosine similarity, -1 to 1). The Worker sets `person_id` with `assigned_by = 'auto'` (and keeps `score`) only where the
face exists, is unassigned or already auto-assigned, the person exists, and the pairing was not rejected by a user. An
unnamed group is provisional: an auto face that sits in an **unnamed** group may be assigned to a **named** person (or to any
other person), exactly as an auto face of a named person may. A face a user decided about never moves. Result:

```json
{"applied": 12, "skipped": [{"face_id": 3, "reason": "user_assigned"}]}
```

Reasons: `no_such_face`, `no_such_person`, `user_assigned` (a user decided, including "not this person"), `rejected`,
`unchanged`. The sketch's rule: match each new face against its nearest *assigned* faces (not a centroid), take the 5
nearest, and assign when they agree on one person and the best similarity is above the threshold (start at 0.5).

A user can **rebuild** a person who looks like several (POST `/api/people/{id}/rebuild`). Every face of it that a user did
not place is released: it arrives through `PullFaces` as unassigned (`person_id` null, `assigned_by` null) with a new `rev`,
and no "not this person" is recorded for it. Faces a user placed stay. A named person is never deleted: with no face a user
placed it keeps its cover face (else its best) as one seed face, still `assigned_by` `auto`, so the group that re-forms around
that face should be given to the named person. An unnamed person left with no faces is deleted, which `PullPeople` reports
as `gone`. A rebuild asks for a reassign pass. A user can undo a rebuild (or a user's merge) for 30 days: the faces arrive
through `PullFaces` as assigned again (`person_id` set, `assigned_by` `auto`) with a new `rev`, and a person made again
has a new id.

**`Clusters`**: args `{"groups": [[501, 502, ...], ...]}` (at most 200 groups of 5000 ids). Each group is faces you think
are one person. For each, the Worker takes the faces that are still unassigned (no person, not decided by a user) and, if
**at least 5** remain (enforced here, whatever you send), makes one unnamed person of them, assigned `auto`, with the
best-scoring face as their cover. A group with fewer is skipped. Faces assigned meanwhile are left out, so sending the
same groups again (after a lost answer, or a second pass) makes nothing new and never an empty person. Result:

```json
{"created": [{"person_id": 31, "face_ids": [501, 502, 503, 504, 505]}], "skipped": [{"index": 1, "eligible": 4}]}
```

An unnamed person that loses all its faces (a user moves them, an `Assign` moves them to a named person, a merge) is deleted,
together with its similarity pairs and decisions; a named person is never deleted for being empty.

**The reassign pass.** Every user correction (naming, moving, rejecting, merging) marks that one is wanted, wakes the
runner, and becomes claimable `reassign` work once corrections have been quiet for 30 seconds (so a burst of edits makes
one pass). To do it: `PullFaces` from your watermark so you have the corrections, re-run the assignment above for every
unassigned and auto-assigned face (more labelled examples now exist; for a face in a person who has faces a user placed, the nearest user-placed face of another person decides if it beats the nearest of its own person by 0.05 and reaches 0.5, and a clear win for its own person keeps it there), send the `Assign`s, then `Clusters` for what is
still unassigned, then `Finish`. Also run `Clusters` after the `faces` queue drains. Corrections that arrive during the
pass keep it wanted.

## Similar people and merging: `SimilarityReplace`, `PullDifferent`, `PullPeople`, `ProposeMerges`

You compute how alike people are (you hold every embedding); the Worker stores and serves it to the owner's screens and
decides, under rules, whether a merge you propose happens. The Worker never reads an embedding.

**`SimilarityReplace`**: args `{"generation": 1767225600000, "pairs": [...], "final": false}`. `generation` is a positive
integer you choose for one whole recompute (use a number that grows, such as the milliseconds since the epoch when you
started). `pairs` is at most **500** per call, each:

```json
{"person_a": 7, "person_b": 12, "score": 0.71, "faces_a": [501, 502], "faces_b": [880, 881, 882]}
```

`score` is 0 to 1 (cosine similarity of the two people, however you define it from their faces; the Worker only orders by
it). `faces_a` are faces of `person_a` (at most **8**) and `faces_b` of `person_b`: the ones that best show the match, best
first; ids that are not live faces of that person are dropped. Either order of `person_a`, `person_b` is fine; a pair with
an unknown person, or a person with itself, is skipped. Send the pairs of a recompute over as many calls as you need, all with
the same `generation`, and `"final": true` on the last. Nothing of a generation is visible until its `final` call, which makes
it the live list and removes the old one in one transaction; a generation never finished is thrown away when another begins.
A final call with no pairs makes the list empty. Result: `{"stored": 480, "skipped": 20, "live": false}` (`live` is true on
the `final` call). A `generation` that is already live is `conflict`. A sensible list is the best few (say 10 to 20) per
person above a floor of your choice, hidden people included or not as you like (they are never shown).

The Worker drops the pairs of a person who is merged away or deleted, and those of the person they were merged into (their
faces changed), the moment it happens; a merge a user makes also asks for a reassign pass, so **recompute the list during
the `reassign` pass** (and after clustering), then replace it. The screens read only the live generation, leaving out hidden
people and pairs a user said are different.

**`PullDifferent`**: args `{"since": "", "limit": 1000}` (`limit` 1 to 5000). Result:
`{"pairs": [{"person_a": 7, "person_b": 12}], "next": "<watermark>", "more": false}`, oldest first, `person_a` < `person_b`.
These are pairs of people a user said are **not** the same: never put them in `SimilarityReplace` and never propose them.
Page with `next` until `more` is false and keep the watermark; pull again before you propose merges and before you
recompute (the Worker also enforces them). When a person is merged into another their decisions pass to the survivor and
are sent again as new entries; entries naming a person who no longer exists can be ignored.

**`PullPeople`**: args `{"since": "", "limit": 1000}` (`limit` 1 to 5000). Result:
`{"people": [{"id": 7, "named": true, "hidden": false}, {"id": 12, "gone": true}], "next": "<watermark>", "more": false}`,
oldest change first. It says who is **named** (has a name; the name itself is never sent) and who is **hidden**, because
naming a person does not mark their faces `assigned_by = 'user'`, so `PullFaces` cannot tell you. Each person appears once per
page with their state as it is now. A person who no longer exists (merged into another, or an unnamed group left empty and
deleted) is `{"id": 12, "gone": true}` with no other fields. A person is listed when they are made, named, un-named, renamed,
hidden, shown or deleted, by a user or by an automatic merge or its undo (the undo's new group is a new person); a merge into a
person who takes the source's name or hidden flag lists the target too. Page with `next` until `more` is false and keep the
watermark (`next` is the one you sent when there was nothing new). A first pull from `""` lists every person that exists
(and any `gone` markers still kept). Gone markers are kept **7 days**, like gone faces; a runner away longer should pull
from `""` again and drop every person it holds that is not listed. A malformed `since` is `invalid`. Naming, un-naming,
renaming, hiding or showing a person from the screens also asks for a reassign pass (the new anchors change what it
decides); a merge a user makes already did; an automatic merge or its undo does not.

**`ProposeMerges`**: args `{"merges": [{"person_a": 7, "person_b": 12, "score": 0.93}, ...]}` (at most 100). The Worker
decides which side goes into which and applies a proposal only if **all** hold: the people exist and differ; neither is
**hidden** (hiding is the owner's deliberate "put away", so hidden people are left alone); **at most one is named** (two named
people are never merged automatically); no "different people" decision exists for the pair; no user said a face of one is not
the other (`face_rejections`); the two are not **together** (they share at least 3 live photos and at least 5% of the photos
of the one with fewer: siblings, not one person); and automatic merging is on. A refusal comes back in `refused` with
a reason: `disabled`, `same`, `no_such_person`, `hidden`, `both_named`, `different`, `together` or `rejected`. A user's own
merge is never refused for being together. The Worker also leaves together pairs out of the merge suggestions and similar people it shows. The unnamed one goes into the named one; of two unnamed groups the
smaller (fewer faces; on a tie the higher id) goes into the larger. Faces that move keep `assigned_by = 'auto'` (a face a user
had assigned keeps that) and take part in later reassign passes as auto faces; the merge does not ask for a reassign pass (the
moved faces reach you through `PullFaces`). Every applied merge is logged for the owner's Undo, which moves those faces into
a fresh unnamed group, marks them "not" the person they joined and records "different people" for the pair. Result:

```json
{"enabled": true, "applied": [{"from": 12, "into": 7, "faces": 31}], "refused": [{"index": 1, "reason": "both_named"}]}
```

`refused` entries give the index into `merges` and a `reason` you can count: `disabled` (the owner turned automatic merging
off: `enabled` is false and nothing was applied), `same`, `no_such_person`, `hidden`, `both_named`, `different`, `rejected`.
Anything refused stays refused until something changes; do not repeat it.

## `Report`

Args (all fields optional except `kinds`):

```json
{"kinds": ["render", "faces"], "models": {"faces": "buffalo_l@1"}, "working": {"faces": 4}, "rate": {"faces": 38.5}, "status": "busy",
 "source": "<id>", "self_update": true, "update_failed": {"source": "<id>", "error": "go build: exit status 1: ..."}}
```

`kinds` the kinds this runner does, `models` the model name+version per kind, `working` how many items of each kind it
holds now, `rate` items per minute, `status` a short line for people (at most 200 characters). The status screen shows
them with whether the runner is online (a live socket; without one, a `Report` in the last 30 seconds). Send a `Report`
**only when something changed**, and every few minutes while idle is plenty: each one is a billed request.

`source`, `self_update` and `update_failed` are described under "Updating itself". A `source` that is not 64 lower-case hex
characters is `invalid`.

Result: `{"reassign_ready": false, "auto_merge": true, "source": "<id>"}`, as on `Claim`.

## Updating itself

A runner on the Linux machine replaces itself with the code the Worker was deployed with, so `npm run deploy` is the only
step. The runner only dials out and holds no secret for it: the code comes over the same bearer-authenticated origin.

- **The source id.** `cloud/scripts/runner-source.mjs` (run by `npm run build`, `deploy`, `dev`, `test` and `typecheck`)
  packs the files `git ls-files runner` lists, less `*_test.go` and anything under `testdata/`, into a deterministic
  `.tar.gz` (names relative to `runner/`, sorted, fixed time, owner and mode `0644`/`0755`). Its SHA-256 in hex is the
  **source id**. The tarball is bundled into the Worker as a data module (`src/worker/runner-source.bin`, not in git and
  not a public asset); the id is `runner-source-id.ts`. Files git does not track yet are not in it.
- **`GET /runner/source`** answers the tarball (`application/gzip`, about 150 KiB) with the id in `X-Source-Id`. Bearer
  token only, like every `/runner/*` route. The runner checks the SHA-256 of what it got against the id it was told.
- **Telling the runner.** Every `Claim` and `Report` result carries `source`, the id the Worker carries. When a Worker
  with this code starts (`npm run deploy` ends with two requests, so that is at once), the Library also pushes
  `{"source":"<id>"}` on every runner socket: an idle runner may have reported nothing to this build, so the runner
  compares, not the Worker.
- **Telling the Worker.** `Report` carries `source`, the id the binary was built from (omit it when unknown: a dev build),
  `self_update` (true when it updates itself; it counts only with a `source`), and, after a failed update,
  `update_failed: {"source": id, "error": text}` (the error is cut to 300 characters). The Library keeps the last
  reported `source` and `self_update` (a report without them clears them, unknown being NULL) and the last failure with its
  time, and `/api/status` shows them in `runner` (`source`, `wantedSource`, `selfUpdate`, `updateFailed`).
- **Waking.** `wakeWanted` also says yes, with the reason "the runner is out of date", when the runner is not there, the
  last runner to report updates itself, its `source` is not the Worker's, and the Worker's id has not failed on it. One
  failure per id stops the waking; the next deploy has a new id and tries again. A runner that never reported an id is
  never out of date. While a Pi is connected the look-again alarm (a minute) runs for this reason too, and a Worker that has
  just started arms it.
- **The runner** (`-self-update`, see `runner/README.md`) updates before it claims anything at start-up, and when a
  push or an answer names another id than its own (and not one that failed in this process): it claims no more, lets what is
  in flight finish, downloads the tarball (at most 32 MB), verifies the hash, unpacks it to `src.new` (plain files only),
  runs the unpacked `service/linux-setup.sh`, builds with `-ldflags "-X main.sourceID=<id>"`, smoke-tests with
  `runner models`, swaps `src.new` and `runner.new` in, installs the unit file if it changed, and exits so that systemd
  starts the new binary. A download that fails or is not the wanted source (a deploy still rolling out) is tried seven times,
  2 seconds apart and then twice as long each time. On any other failure, or the last of those,
  the old binary and source stay, the leftovers are removed, the failure is reported once and that id is not tried again
  until the process restarts.

A deploy restarts the `Library` object on the new code (it aborts when a Worker with a newer build calls it, see the README),
which drops the runner's WebSocket; the runner reconnects on its own.

## Limits to keep in mind

- Durable Object SQLite: a row or blob is at most 2 MB (a face row is about 2.2 KB), a query takes at most 100 bound
  parameters (the Worker passes id lists as JSON for this reason, so you may send up to the call limits above), and the
  database is at most 10 GB. 120,000 faces are about 270 MB with their indexes, plus the photos.
- A Worker invocation has 128 MB of memory and a call a bounded CPU time: that is why pages and calls are capped.
- `StoreFaces` is one transaction; a call that returns an error changed nothing.
- Every download the runner makes needs a deadline and a size cap.

## Typical faces of a person: `Representatives`

You hold every embedding, so you know which faces are typical of a person. The Worker stores what you send as the faces it
offers a user who wants to change a person's picture, and as the seeds of a rebuild; it never reads an embedding.

**`Representatives`**: args `{"people": [{"person_id": 7, "faces": [501, 530, 502], "core": [501, 502]}]}`, at most **500**
people a call. For each person:

- `faces` (at most **12** face ids, most typical first): faces to suggest as the person's picture. Spread them over the years
  so that a person who changed is shown at several ages, and leave out faces that are blurry, small or turned away.
- `core` (at most **5** face ids): faces you are confident are one and the same individual, the most typical face and its
  nearest look-alikes. A rebuild of a named person with no face a user placed keeps these (those still in the person) as seeds, and the
  group that forms around them gets the person back, so a face that might be somebody else does not belong here.

For each person that exists the Worker replaces both stored lists with the ids that are live faces of that person at that
moment; other ids are dropped silently and a person who does not exist is skipped. An empty list clears it. The lists are
checked again whenever they are read, because a face may have left the person since. Result: `{"stored": 480, "skipped": 20}`
(`skipped` counts the people who do not exist). Errors: `invalid` for a list that is too long or an id that is not an integer.

Send it for the people whose faces changed, after clustering and after the `reassign` pass, for example together with the
similarity list. A person you have not sent gets a suggestion list of their sharpest faces (by detection score) from the Worker
until you do. A user can also choose the picture; that face is then one a user placed, and it stays the person's picture
while it is a live face of that person.

