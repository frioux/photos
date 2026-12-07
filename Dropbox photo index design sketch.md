# Dropbox photo index: design sketch

Dec 5, 2026 · @Frew Schmidt

## Goal and scope

A household, Cloudflare-hosted service that indexes every photo in a Dropbox account through the Dropbox API and serves a fast web UI for one query: photos containing all of a chosen set of people, within a date range.

Dropbox stays the only store of original files. The service keeps a rebuildable index (Cloudflare D1) and a thumbnail cache (R2). Losing that data costs reindexing time and the manual face-naming work, nothing else.

**Hosting.** Cloudflare's developer platform is the target, at an estimated $6 a month for 100,000 photos (see Cost). The fallback, if cost or platform limits become a problem, is the same pipeline on one home machine. Hosting puts thumbnails and face embeddings of family members on Cloudflare, behind passkey sign-in; originals stay only in Dropbox.

**Users.** A handful of household members each sign in with a passkey, and an existing member invites the next with a single-use link. Everyone sees the same library and the same named people. Three roles: `owner` (manages users and the Dropbox link), `editor` (can name and correct faces), and `viewer` (search and browse only, the likely role for children). One Dropbox account is linked, by the owner. Open points: whether photos also live in a second person's Dropbox, and whether viewer accounts need folder restrictions; v1 has neither.

In scope:

- Index by capture date, Dropbox path, GPS location, and detected faces.
- Pick up new, moved, and deleted files without a manual rescan.
- Search by one or more people (AND), date range, and path prefix.
- Name, merge, and correct face clusters.

Out of scope for v1:

- Writing anything to Dropbox, except one deferred call: deleting a photo a user deleted here, an hour later (`files/delete_v2`, scope `files.content.write`).
- Uploading, editing, albums, sharing outside the household, per-user libraries.
- Video face detection (videos get a poster, a hover preview, a length and a recording time from the runner's ffmpeg, but no faces).
- Mobile app; the web UI should be usable in a phone browser.
- Semantic or text search ("beach", "dog") until milestone 7; see Semantic search.

## Architecture

One TypeScript Cloudflare Worker runs three queue-driven stages and the HTTP API, all sharing one D1 database. Face detection is the only Python: a small container the Worker calls, because the face models have no TypeScript equivalent that fits inside a Worker. Each stage records progress in a status column, so work can stop at any point and resume.

1. **Sync worker** holds a Dropbox cursor. It lists the whole account, then follows changes announced by the Dropbox webhook, and upserts or tombstones rows in `photos`.
2. **Fetch worker** takes photos with no stored thumbnail, requests a server-rendered JPEG from Dropbox, and writes two sizes to an R2 bucket. It also extracts capture time and GPS.
3. **Face worker** sends the large thumbnail to the Python face container for detection, stores one row per face with an embedding, and assigns each face to a person or leaves it unassigned.
4. **HTTP server** serves the JSON API, the thumbnails from R2, and the static frontend. Full-resolution views fetch a temporary link from Dropbox on demand.

The index is eventually consistent. A photo appears in date and path search once the fetch worker has processed it, and in face search once the face worker has. The UI shows queue depths so lag is visible.

Originals are never downloaded in the normal path. The large Dropbox thumbnail is the input for both face detection and on-screen display.

## Cloudflare deployment

Cloudflare is the primary deployment: one TypeScript Worker, D1, R2, Vectorize, Queues, and one container for the Python face code. Nothing runs at home. Each stage in Architecture maps onto it as follows, with the local fallback beside it.

| Stage | On Cloudflare | Local fallback |
| --- | --- | --- |
| Change detection | Dropbox webhook to `/webhook/dropbox`, plus a 15-minute cron trigger as a safety net | `list_folder/longpoll` |
| Sync | Queue consumer with concurrency 1; one listing page per message | Loop in one process |
| Thumbnails and dates | Queue consumer; one thumbnail batch per message; JPEGs written to R2 | Background task; JPEGs written to a directory |
| Face detection | Queue consumer calls the face container (Python, InsightFace), which sleeps when idle | Local process pool |
| Nearest-face search | Vectorize index, 512 dimensions, cosine | In-memory array |
| Index | D1 | SQLite file |
| API and frontend | The same Worker: JSON API, static assets, thumbnails streamed from R2 | Local HTTP server |
| Login | Passkeys (WebAuthn) verified by the Worker; sessions in D1 | The same passkey code |

**Face container.** A Python HTTP service with three routes: detect (boxes, embeddings, and a small crop per face), render (JPEGs for files Dropbox cannot thumbnail), and cluster. The Worker starts it on demand and it sleeps after a few idle minutes, so it bills only while indexing. The Worker, not the container, writes to D1, R2, and Vectorize.

**Bounded work.** Each queue message does a small fixed amount: one listing page, one thumbnail batch, or one photo's faces. That keeps every invocation inside Worker CPU, memory, and subrequest limits and makes retries cheap. Every stage is idempotent, keyed on `dropbox_id` and `content_hash`. The initial crawl is the same loop: each sync message processes one page and enqueues the next.

**Keeping the fallback open.** Dropbox, the database, object storage, vector search, and the job queue each sit behind a small interface. The local deployment supplies different implementations of those five and the same pipeline code.

## Dropbox integration

The service uses five endpoints and writes nothing except one deferred `files/delete_v2` (a photo a user deleted here, an hour later). Items marked "verify" are from memory or from secondary sources and should be checked against the current HTTP reference before coding.

| Need | Endpoint | Notes |
| --- | --- | --- |
| Auth | OAuth 2 code flow with PKCE, offline access | A one-time owner-only setup route runs the flow and stores the refresh token in D1, encrypted with a key held as a Worker secret. Create the Dropbox app with Full Dropbox access, not App folder. Scopes: `files.metadata.read`, `files.content.read`, and `files.content.write` for the deferred delete. |
| Initial crawl | `files/list_folder` with `recursive: true`, then `list_folder/continue` | List from the account root (empty path), so every folder is covered. Persist the cursor after every page so a crash resumes mid-crawl. |
| Change detection | Dropbox webhook, then `list_folder/continue` on the saved cursor | The webhook only says the account changed; the cursor call returns what changed. `files/list_folder/longpoll` replaces the webhook in the local fallback. |
| Pixels | `files/get_thumbnail_batch` | Up to 25 per call; supports jpg, jpeg, png, tiff, tif, gif, webp, ppm, bmp; files over 20 MB are not converted ([SDK docs](https://docs.rs/dropbox-sdk/latest/dropbox_sdk/async_routes/files/fn.get_thumbnail_batch.html)). Request `w2048h1536` JPEG. |
| Capture time and GPS | `files/get_metadata` with `include_media_info: true` | One call per file; there is no batch form. `list_folder` stopped returning media info in December 2019 ([API spec](https://raw.githubusercontent.com/dropbox/dropbox-api-spec/master/files.stone), [forum](https://www.dropboxforum.com/discussions/101000014/list-folder-is-not-returning-media-info/855501/replies/855505)). The result can be `pending`; requeue those. |
| Full-resolution view | `files/get_temporary_link` | Fetched on click, not cached. Verify the link lifetime. |

**Webhook.** Register `/webhook/dropbox` in the Dropbox app console. The route answers the verification `GET` by echoing the `challenge` parameter. On `POST` it checks the `X-Dropbox-Signature` header (HMAC-SHA256 of the body with the app secret), enqueues one sync message, and returns immediately. Dropbox sends bursts, so the sync consumer coalesces: if a sync is already queued or running, extra notifications are dropped. Verify these details against the current webhook docs.

**What gets indexed.** The whole account is listed, and the sync stage keeps only media files, chosen by extension: `jpg`, `jpeg`, `png`, `heic`, `heif`, `tif`, `tiff`, `gif`, `webp`, `bmp`; camera RAW (`dng`, `cr2`, `cr3`, `nef`, `arw`, `raf`, `orf`, `rw2`); and video (`mov`, `mp4`, `m4v`, `avi`), which is indexed by date and path, and the runner (with ffmpeg) adds a poster, a three-second hover preview, the length and the recording time. Every other file is dropped at sync time and never stored. An optional list of excluded path prefixes, editable by the owner, keeps out things like screenshots or scanned documents; excluded photos are removed from the index and their thumbnails deleted. Because the cursor covers the whole account, edits to unrelated files also trigger the webhook; those syncs find nothing to keep and cost almost nothing. Verify whether mounted shared folders appear in a recursive listing from the root.

**Formats the thumbnail endpoint does not list.** HEIC and camera RAW are absent from the supported list above, and iPhone photos are HEIC by default. Dropbox staff have said the endpoint handles more types than it documents, but advise relying only on the documented list. So the fetch stage tries the thumbnail call for every image and treats HEIC success as a bonus, not a guarantee. On an unsupported-extension or conversion error it falls back to `files/download` and renders the JPEG in the face container (`pillow-heif` for HEIC, `rawpy` for RAW). The same fallback covers files over 20 MB. Build the fallback behind one function so the rest of the pipeline does not care which path produced the thumbnail.

**Identity.** Key every photo on the Dropbox file `id`, which survives moves and renames. Store `rev` and `content_hash`. A changed `content_hash` on a known `id` clears the thumbnail and faces and requeues the photo. A new `id` with a `content_hash` already in the index is a duplicate; record it, and copy face rows instead of recomputing.

**Deletes.** `continue` reports deletions by path only. Mark matching rows (and everything under a deleted folder path) as deleted, and purge after a grace period so a move that arrives as delete-then-add does not lose face assignments.

**Rate limits.** Treat HTTP 429 as normal: sleep for `Retry-After`, then retry. Cap concurrency at a small fixed number (start with 4). The `get_metadata` pass is the slow one at one call per photo; it runs in the background and does not block thumbnails or faces.

**Cursor reset.** If `continue` returns a reset error, start a fresh recursive listing and reconcile against existing rows by `id` instead of wiping the index.

## Data model

One D1 database (SQLite dialect) plus an R2 bucket of JPEGs. All state that cannot be recomputed from Dropbox lives in `people`, `faces.person_id`, and `faces.assigned_by`; protect it with D1's point-in-time restore plus a weekly export to R2.

```sql
CREATE TABLE sync_state (
  key   TEXT PRIMARY KEY,      -- 'cursor', 'refresh_token', 'exclude_prefixes'
  value TEXT NOT NULL
);

CREATE TABLE photos (
  id            INTEGER PRIMARY KEY,
  dropbox_id    TEXT NOT NULL UNIQUE,   -- 'id:...' stable across moves
  path_lower    TEXT NOT NULL,          -- for prefix search
  path_display  TEXT NOT NULL,
  rev           TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  size          INTEGER NOT NULL,
  server_modified TEXT NOT NULL,
  taken_at      TEXT,                   -- ISO 8601 UTC; best available, see below
  taken_source  TEXT,                   -- derived from the per-source columns date_media_info, date_exif_original, date_exif_digitized, date_exif_modified, date_gps, date_filename, client_modified, server_modified (and exif_offset), by the owner's order; 'media_info' | 'exif_original' | 'exif_digitized' | 'exif_modified' | 'gps' | 'filename' | 'client_modified' | 'modified'
  lat REAL, lon REAL,
  width INTEGER, height INTEGER,
  kind          TEXT NOT NULL,          -- 'photo' | 'video'
  thumb_state   TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | unsupported
  meta_state    TEXT NOT NULL DEFAULT 'pending',
  face_state    TEXT NOT NULL DEFAULT 'pending',
  face_model    TEXT,                   -- model name+version that produced the faces
  deleted_at    TEXT,
  error         TEXT
);
CREATE INDEX photos_taken ON photos(taken_at) WHERE deleted_at IS NULL;
CREATE INDEX photos_path  ON photos(path_lower);
CREATE INDEX photos_hash  ON photos(content_hash);

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,   -- display name chosen at registration
  invited_by    INTEGER REFERENCES users(id),
  role          TEXT NOT NULL,          -- 'owner' | 'editor' | 'viewer'
  created_at    TEXT NOT NULL
);

-- Cookie sessions issued after a passkey sign-in.
CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,         -- SHA-256 of the cookie value
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL
);

CREATE TABLE passkeys (
  credential_id TEXT PRIMARY KEY,       -- base64url
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key    BLOB NOT NULL,
  counter       INTEGER NOT NULL DEFAULT 0,
  transports    TEXT,                   -- JSON array
  label         TEXT,                   -- 'Frew's phone'
  created_at    TEXT NOT NULL,
  last_used_at  TEXT
);

CREATE TABLE invites (
  token_hash  TEXT PRIMARY KEY,         -- SHA-256 of the link token
  role        TEXT NOT NULL,            -- role the new user receives
  created_by  INTEGER NOT NULL REFERENCES users(id),
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  used_by     INTEGER REFERENCES users(id)
);

CREATE TABLE people (
  id      INTEGER PRIMARY KEY,
  name    TEXT,                         -- NULL until named
  hidden  INTEGER NOT NULL DEFAULT 0,   -- strangers, statues, etc.
  cover_face_id INTEGER
);

CREATE TABLE faces (
  id          INTEGER PRIMARY KEY,
  photo_id    INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  x REAL, y REAL, w REAL, h REAL,       -- normalized 0..1 box
  det_score   REAL NOT NULL,
  embedding   BLOB NOT NULL,            -- 512 float32, L2-normalized
  person_id   INTEGER REFERENCES people(id) ON DELETE SET NULL,
  assigned_by TEXT                      -- 'auto' | 'user' | NULL
);
CREATE INDEX faces_person ON faces(person_id, photo_id);
CREATE INDEX faces_photo  ON faces(photo_id);

CREATE TABLE face_rejections (          -- "not this person" decisions
  face_id   INTEGER NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  PRIMARY KEY (face_id, person_id)
);
```

**Capture time.** Every source is stored per photo, so which date is searched and sorted on can change later without indexing again: Dropbox `media_info.time_taken`, the three EXIF times (original, digitized, modified; read from the first bytes of the file, including a HEIC's Exif item), the GPS fix's UTC time, a date pattern in the filename, the file's `client_modified` (its modified time on the uploading device, if plausible and not after the upload), and `server_modified`. `taken_at` is the first of them in an owner-set order (that default order), and `taken_source` records which, so the UI can flag low-confidence dates. Changing the order derives every photo again from the stored columns.

**Thumbnail store.** R2 keys are `thumbs/<dropbox_id>/lg.jpg` (2048 px long edge, used for detection and the lightbox) and `thumbs/<dropbox_id>/sm.jpg` (640 px, used for the grid). Both sizes are requested from Dropbox in the same batch call, two entries per photo, so the Worker never resizes images. Face crops (about 160 px) come back from the container at detection time and are stored as `faces/<face_id>.jpg`.

**Embedding search.** Embeddings live in two places. The D1 blob is the source of truth, used for clustering and for rebuilding the index. A Vectorize index (512 dimensions, cosine) keyed by face id serves nearest-neighbor lookups during assignment; it returns face ids, and the Worker reads their `person_id` from D1. The local fallback loads the blobs into one in-memory array instead.

## Face pipeline

Detection and embedding use InsightFace's `buffalo_l` pack (SCRFD detector, ArcFace 512-d embeddings) through ONNX Runtime on CPU, inside the face container. Its pretrained weights are licensed for non-commercial use, which fits a personal tool; verify before any other use.

**Per photo.** Load the `lg` thumbnail, apply EXIF orientation if present, and detect faces. Drop detections with `det_score` below 0.6 or a box shorter than 40 px on its short side. Store each remaining face with its normalized box and L2-normalized embedding, write its crop to R2 and its vector to Vectorize, then set `face_state = 'done'` and record `face_model`.

**Assignment.** For each new face, query Vectorize for its nearest faces and keep the 5 nearest that are already assigned. If the top matches agree on one person and the best similarity is above the auto-assign threshold (start at 0.5, tune on real data), set `person_id` with `assigned_by = 'auto'`. Otherwise leave it unassigned. Matching against nearest faces, not a per-person centroid, lets one person span ages; this matters for children.

**Clustering the unassigned.** A scheduled job sends the unassigned embeddings to the face container, which groups them (HDBSCAN, or agglomerative with a distance cutoff) and creates an unnamed `people` row per cluster with at least 5 faces. These show up in the UI as suggestions to name, merge, or hide.

**Corrections.** User actions are authoritative and sticky:

- Naming a person sets `people.name`.
- Merging A into B reassigns A's faces to B and deletes A.
- Moving a face sets `person_id` with `assigned_by = 'user'`. Automatic jobs never touch rows where `assigned_by = 'user'`.
- "Not this person" clears `person_id`, marks it `user`, and records the rejected pairing so the face is not auto-assigned back.
- Hiding a person sets `hidden = 1` and removes them from pickers.

After a batch of corrections, a reassign job re-runs assignment for `auto` and unassigned faces, since more labeled examples improve matching.

**Model upgrades.** Embeddings from different models are not comparable. Changing `face_model` means re-embedding every face; keep user assignments by matching new detections to old boxes by overlap.

## Search API and web UI

The core query returns photos that contain every selected person within a date range, newest first, in under 100 ms on a library of a few hundred thousand photos.

```sql
SELECT p.id, p.taken_at, p.path_display, p.width, p.height
FROM photos p
JOIN faces f ON f.photo_id = p.id
WHERE f.person_id IN (:a, :b, :c)
  AND p.taken_at >= :from AND p.taken_at < :to
  AND p.deleted_at IS NULL
  AND p.path_lower LIKE :prefix || '%'      -- optional
GROUP BY p.id
HAVING COUNT(DISTINCT f.person_id) = 3     -- number of people selected
ORDER BY p.taken_at DESC
LIMIT :n;
```

Page with a keyset cursor on `(taken_at, id)`, not `OFFSET`, so deep scrolling stays fast.

**Endpoints**

| Method and path | Purpose |
| --- | --- |
| `GET /api/photos?people=1,2&from=&to=&prefix=&mode=all&cursor=` | Search. `mode=any` switches AND to OR. No `people` returns the plain timeline. |
| `GET /api/photos/{id}` | Metadata, faces with boxes and people, map coordinates. |
| `GET /api/photos/{id}/original` | 302 redirect to a fresh Dropbox temporary link. |
| `GET /thumb/{id}/{size}` | Cached JPEG with a long `Cache-Control` and an ETag from `content_hash`. |
| `GET /api/people` | Named and suggested people with face counts and cover crop. |
| `PATCH /api/people/{id}` | Rename or hide. |
| `POST /api/people/{id}/merge` | Merge another person into this one. |
| `PATCH /api/faces/{id}` | Assign to a person, or reject the current one. |
| `GET /api/folders?prefix=` | Child folders with photo counts, for the path browser. |
| `GET /api/status` | Queue depths per stage, last sync time, error count. |

**Screens**

- **Search (home).** A people picker (chips with face crops, type to filter), a date range control with year and month shortcuts, an optional folder filter, and a virtualized justified grid of `sm` thumbnails grouped by month. Filter state lives in the URL so searches are bookmarkable.
- **Lightbox.** `lg` thumbnail, arrow-key navigation, face boxes on hover with a click to reassign, capture date and its source, Dropbox path, a link to open the original, and a small map when GPS exists.
- **People.** Named people first, then suggested clusters by size. Each opens a grid of face crops with multi-select for move, reject, and merge.
- **Status.** Indexing progress and failed items with their errors and a retry button.

**Speed.** The grid never waits on Dropbox: every image it shows comes from R2 with long cache headers. Request thumbnails by known aspect ratio so the layout does not reflow as images load.

**Sign-in.** Passkeys (WebAuthn) only: no passwords, no email, no third-party identity provider. The Worker is the relying party and the site's hostname is the RP ID.

- **Bootstrap.** Visiting `/setup` with the `BOOTSTRAP_TOKEN` deploy secret registers the first passkey as `owner`. The route refuses once an owner exists.
- **Invites.** An owner creates a single-use link with a role and a 7-day expiry. Whoever opens it picks a display name, registers a passkey, and becomes a user with that role. Only the token's hash is stored.
- **More devices.** A signed-in user can add and remove their own passkeys from a settings screen. Encourage two per person.
- **Sessions.** A successful sign-in sets an HttpOnly, Secure, SameSite=Lax cookie; its hash goes in `sessions` with a 30-day sliding expiry. WebAuthn challenges live in a short-lived signed cookie, not the database.
- **Authorization.** Every `/api` and `/thumb` route requires a session. People and faces write endpoints need `editor` or `owner`. `/api/users` and `/api/invites` need `owner`. `/webhook/dropbox` has no session and relies on the Dropbox signature.
- **Recovery.** A user who loses every passkey gets a fresh invite from an owner, attached to their existing account. If the only owner is locked out, rotating `BOOTSTRAP_TOKEN` re-enables `/setup` once.

Auth routes: `POST /api/auth/register/options` and `/verify`, `POST /api/auth/login/options` and `/verify`, `POST /api/auth/logout`, `GET /api/me`, `POST /api/invites`, `GET` and `DELETE /api/users`.

## Stack and repo layout

A TypeScript Worker carries everything except face detection, which stays in Python inside one container because the face models are Python-native. One `wrangler deploy` ships the Worker, its bindings, the static frontend, and the container image.

| Concern | Choice |
| --- | --- |
| HTTP and routing | Cloudflare Worker with Hono |
| Dropbox | Thin `fetch` client for the six endpoints used; no SDK |
| Database | D1, plain SQL migrations in numbered files applied with `wrangler d1 migrations` |
| Object storage | R2 bucket for thumbnails, face crops, and database exports |
| Vector search | Vectorize index, 512 dimensions, cosine |
| Jobs | Cloudflare Queues (`sync`, `fetch`, `faces`) with a dead-letter queue each; cron triggers for the safety-net sync, clustering, and exports |
| Faces | Cloudflare Container running FastAPI + `insightface` + `onnxruntime`, with `pillow-heif`, `rawpy`, and `hdbscan` |
| Auth | Passkeys via the SimpleWebAuthn server and browser packages; cookie sessions in D1 |
| Frontend | Vite + React + TypeScript, TanStack Virtual for the grid, served as Worker static assets |
| Config | `wrangler.jsonc` bindings; Dropbox app key and secret and the token encryption key as Worker secrets |

```
photoindex/
  worker/
    src/
      index.ts           # Hono app, queue and cron handlers
      env.ts             # binding types
      ports/             # interfaces: DropboxPort, Db, Blobs, Vectors, Jobs
      adapters/cf/       # D1, R2, Vectorize, Queues implementations
      dropbox.ts         # auth, list, continue, thumbs, metadata, temp links
      webhook.ts         # challenge + signature check
      sync.ts            # cursor loop -> photos upserts and tombstones
      fetch.ts           # thumbnails + capture time, container render fallback
      faces/
        consumer.ts      # calls container, writes faces, vectors, crops
        assign.ts        # nearest-neighbor assignment
        cluster.ts       # scheduled clustering via container
      auth.ts            # passkey registration, sign-in, invites, sessions
      api/
        photos.ts  people.ts  faces.ts  folders.ts  status.ts  users.ts
    migrations/          # 0001_init.sql, ...
    test/
    wrangler.jsonc
  face-container/
    Dockerfile
    app.py               # /detect, /render, /cluster
  frontend/
    src/  (Search, Lightbox, People, Status)
  README.md
```

**Testing.** Run Worker tests with Vitest and the Workers test pool, which provides local D1, R2, and Queues. Put Dropbox behind `DropboxPort` and test sync, fetch, and deletes against a fake that replays recorded list and continue responses. Test the search query and the correction rules against a seeded database. The face container gets its own pytest suite with a small fixture set of public-domain images.

## Semantic search

Text search over photo content ("beach", "dog", "birthday cake") is an optional seventh milestone that adds an estimated $1 to $4 per 100,000 photos once, and about $0.03 a month after. It reuses the face container, so it adds no new infrastructure.

**Design.** The container gains a CLIP-family model (OpenCLIP ViT-B/32, 512 dimensions, is the starting point). At indexing time it embeds each `lg` thumbnail in the same call that detects faces. Photo embeddings go to a second Vectorize index keyed by photo id. At query time the Worker sends the text to the container's `/embed-text` route, queries Vectorize for the nearest photos, then applies the people, date, and folder filters in D1.

**Search behavior.** `GET /api/photos` gains a `q` parameter. Semantic results are a ranked top-N, not an exhaustive set, so the UI orders them by relevance and shows a cap. Store `taken_at` as Vectorize metadata so a date range can narrow the vector query itself.

**The trade-off is the first query.** The text encoder lives in the container, which sleeps when idle. The first semantic search after a quiet period waits for a cold start of several seconds; later ones are fast. A container kept awake costs about $0.05 an hour in memory, so staying warm during a browsing session is cheap.

| Approach | One-time cost per 100,000 photos | Query path | Notes |
| --- | --- | --- | --- |
| CLIP in the face container (chosen) | $1 to $4, at 0.5 to 2 extra vCPU-seconds per photo | Container embeds the query; cold start on first use | Standard approach; matches visual concepts directly |
| Captions from a Workers AI vision model, embedded as text | About $37, at roughly 6,400 input tokens per image on `llama-3.2-11b-vision-instruct` | Worker only; no cold start | Captions are readable and searchable as text, but quality depends on the caption |

Rates are from [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing) and the Containers pricing cited under Cost; the per-image token count and per-photo CPU times are assumptions to measure. If the cold start proves annoying, the caption approach can be added later without changing the search API.

**Schema additions.** `photos.semantic_state` and `photos.semantic_model`, following the same pattern as `face_state` and `face_model`.

## Cost

Running on Cloudflare should cost about $6 a month for a 100,000-photo library, plus a one-time indexing charge of roughly $4 to $10. These are estimates built from list prices and assumed sizes; the first milestone that touches real data should measure them.

| Item | Assumption | Monthly cost |
| --- | --- | --- |
| Workers Paid plan | Required for Queues and Containers; includes request, D1, and container allowances | $5.00 |
| R2 thumbnails | 100,000 photos at about 350 KB (`lg`) plus 40 KB (`sm`) is about 40 GB; $0.015 per GB after the first 10 GB | about $0.45 |
| Vectorize | 200,000 faces at 512 dimensions is about 100 million stored dimensions at $0.05 per 100 million | about $0.05 |
| D1 | Under 1 GB including embedding blobs; inside the plan allowance | $0 |
| Queues, cron, requests | A few million operations during backfill, little after | under $1, mostly $0 |
| Face container, steady state | New photos only; inside the included 375 vCPU-minutes and 25 GiB-hours | $0 |
| Sign-in | Passkeys and sessions run in the Worker and D1; no separate product | $0 |

**One-time backfill.** Face detection is the only heavy compute. On a 1 vCPU, 6 GiB container instance, assuming 1 to 3 seconds per photo, 100,000 photos use 100,000 to 300,000 vCPU-seconds. At $0.000020 per vCPU-second and $0.0000025 per GiB-second that is $3.50 to $10.50 before the included allowance. Container rates are from [Cloudflare's Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/); other rates are from the [Cloudflare pricing page](https://www.cloudflare.com/plans) and should be rechecked.

**How it scales.** Each extra 100,000 photos adds about $0.60 a month in R2 and the same one-time backfill. Storage grows with photo count, not original file size, because only thumbnails are stored.

**When to fall back to local.** If measured cost passes the ceiling set in Open questions, or a platform limit blocks a stage (container memory for the face model is the most likely), move that stage or the whole pipeline to the local deployment. A hybrid also works: keep the Worker, D1, and R2 on Cloudflare and run only the face container at home, pulling from the `faces` queue.

**Models at home, index in the cloud.** Running the face and image-embedding models on a home machine saves the one-time backfill, an estimated $5 to $15 per 100,000 photos with semantic search included, and nothing per month. The monthly bill stays near $6 because it is the Workers plan and R2 storage, and steady-state container use was already inside the plan's allowance.

|  | Models in a Cloudflare container | Models on a home machine |
| --- | --- | --- |
| Monthly cost | About $6 | About $6 |
| One-time cost per 100,000 photos | $5 to $15 | $0 plus electricity |
| Indexing new photos | Within minutes, any time | When the home machine is on |
| Model size and speed | Limited by container memory and CPU | Can use a GPU or Apple Silicon and larger models |
| Text search | Container embeds the query; cold start on first use | Needs a query-time text encoder in the cloud anyway |

So the reasons to do it are speed and model headroom, not money. The mechanics are small: the home process is the same container image run under Docker. It pulls jobs from the `faces` queue over HTTP with an API token, reads thumbnails through the Worker, and posts results back, so nothing at home accepts inbound connections. The one piece that cannot move home is the text encoder for semantic queries, since search must work when the home machine is off; it would stay as a small container or be replaced by the caption approach.

## Build order

Six milestones plus an optional seventh, each usable on its own and each ending in a check that can be run against a real Dropbox folder. Use a development-only path filter to point early milestones at a small subfolder (a few hundred photos) before the full library.

1. **Auth and crawl.** Worker and D1 setup; passkey sign-in with owner bootstrap; OAuth flow, token storage, recursive listing into `photos`, cursor persistence. *Check:* row count matches the number of photo and video files in the account; a crawl interrupted mid-way resumes from the saved cursor and finishes without duplicates.
2. **Change tracking.** Webhook route with signature check, cron safety net; adds, moves, edits, deletes, cursor reset. *Check:* add, rename, and delete a file in Dropbox and see each reflected within a minute, with the moved file keeping its row.
3. **Thumbnails and dates.** Fetch consumer, R2 layout, container render fallback, `taken_at` resolution, 429 handling. *Check:* every photo ends as `done` or `unsupported` with a reason; a HEIC file and a file over 20 MB both get thumbnails.
4. **Timeline UI.** Search endpoint without people, virtualized grid, lightbox, folder filter, status page, invites and roles. *Check:* scrolling several years of photos stays smooth; date-range and folder filters return correct sets.
5. **Faces.** Face container, detection, embeddings in Vectorize, assignment, clustering, measured cost per 1,000 photos, People screen with name, merge, move, reject, hide. *Check:* after naming about ten clusters, new photos of those people are auto-assigned; a user correction survives a reassign job.
6. **People search.** People picker wired into search with AND and OR modes, URL state. *Check:* selecting two named people and a year returns only photos containing both, and the query time shown on the status page is under 100 ms.

**Milestone 7, optional: semantic search.** CLIP model in the container, photo embeddings in a second Vectorize index, `q` parameter, relevance-ordered results. Backfill existing photos from their R2 thumbnails without calling Dropbox. *Check:* "beach" and "dog" return sensible photos; combining a text query with a person and a year works; measured backfill cost per 1,000 photos is recorded.

Later, if wanted: map view with clustering, the local fallback deployment, `sqlite-vec`, video keyframe faces, export of face tags to XMP sidecars.

## Open questions

Decisions for the owner:

- [ ] Library size (photo count and total bytes). This sets how long the first index takes and whether brute-force embedding search holds.
- [ ] Which paths, if any, to exclude from the account-wide index (screenshots, scans, app folders).
- [ ] Monthly cost ceiling for Cloudflare hosting, above which the local fallback is preferred.
- [ ] Which hostname the Worker is served on. Passkeys are bound to it, so changing it later means everyone registers again.
- [ ] Whether face names should eventually be written back to the files as XMP. Apart from the deferred delete, v1 is read-only, which keeps the Dropbox scopes minimal.

To verify against the Dropbox HTTP reference before coding:

- [ ] Whether `get_thumbnail_batch` (or `get_thumbnail_v2`) accepts HEIC today, and whether returned thumbnails are already orientation-corrected.
- [ ] Whether thumbnail entries can be addressed by file `id` or need a path.
- [ ] Exact scope names, longpoll timeout range, and temporary link lifetime.
- [ ] How often `media_info` comes back `pending` or empty for older files, and whether `time_taken` is in UTC or local time.

To verify on the Cloudflare side:

- [ ] That InsightFace with `buffalo_l` loads and runs inside the chosen container instance's memory, and how long a cold start takes.
- [ ] Current Worker limits per queue invocation (CPU time, memory, subrequests) against a 24-entry thumbnail batch.
- [ ] D1 database size limit and restore window; Vectorize limits on vectors per index and query `topK`.
- [ ] That the SimpleWebAuthn server package runs in the Workers runtime without Node-only APIs.
