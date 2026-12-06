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

Vars `RP_ID` and `ORIGIN` are in `wrangler.jsonc` (`photos.frew.co`). Deploy is `npm run deploy`; the R2 bucket
`photos` must exist first.

## Dropbox app console

Create an app at https://www.dropbox.com/developers/apps:

1. Scoped access, **Full Dropbox** (not App folder), so the whole account is listed.
2. Permissions tab: tick `files.metadata.read` and `files.content.read`, then Submit. (The authorize request names
   no scopes, so Dropbox grants whatever is ticked here; do this before linking.)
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
due), R2 clean-up, then thumbnail and metadata units (side by side, unit after unit, for up to about 20 seconds), then re-arms while anything is left. A
429 sets the next alarm to `Retry-After` for everything (the object never sleeps); other errors back off and, after five
in a row, stop until the next webhook, cron or retry.

- Thumbnails: `files/get_thumbnail_batch` (content host), four photos per alarm (a 2048x1536 and a 640x480 JPEG each,
  by file id, `bestfit`), written to R2 as `thumbs/<dropbox id>/lg.jpg` and `sm.jpg`. A reply is capped at 16 MB; a bigger
  one is retried one photo at a time. HEIC and RAW are tried too; files Dropbox cannot convert (and files over 20 MB, which
  are not asked about) become `unsupported` with the reason in `error`, other failures `failed`. Videos are `unsupported`.
  The Worker never resizes anything.
- Metadata: `files/get_metadata` with media info, sixteen files per alarm, four at a time. `taken_at` comes from
  media info, else a date in the file name, else `server_modified` (`taken_source` says which). Media info Dropbox
  reports as `pending` is asked again 10, 20, 30 and 40 minutes later, then the best other source is used.
  Dropbox's `time_taken` is the camera's wall-clock time with a `Z`; the UI shows it without a zone shift.
- `GET /thumb/<dropbox id>/<version>/sm|lg` (session required; the photo list gives `dropboxId` and `thumbVersion`)
  streams `thumbs/<dropbox id>/<size>.jpg` from R2 without asking the Library, `Cache-Control: private, max-age=31536000,
  immutable`, ETag from the version, 404 if the object's stored version differs. `GET /api/photos/<id>/original`
  redirects to a fresh Dropbox temporary link (valid four hours), never cached.
- One file Dropbox always errors on cannot stall the queue: a failing batch is retried photo by photo and the photo that
  fails alone is marked `failed` (same for metadata). If nothing succeeds the error backs off, and after five rounds the
  photos at the head of the queue are marked `failed` so the rest go on.
- Failed thumbnails and metadata are listed on the status screen; an editor or owner can put them back with
  `POST /api/status/retry`.
- No setup beyond the existing bucket: the scopes `files.metadata.read` and `files.content.read` already cover these calls.
  A Library created by the listing-only version is upgraded when the object starts (columns, indexes, pending videos
  set to `unsupported`, a crawl in progress continues); test/upgrade.test.ts runs that path.

## Faces and people (the runner)

Model work is done by a home runner that dials out: see `RUNNER.md` for the whole protocol (`/runner/rpc`, the
`/runner/ws` WebSocket, thumbnail and crop uploads). The Library keeps the queue in the `photos` columns (`render_*`,
`face_*`: state, tries, a not-before time that is a lease or a retry wait, error), `people`, `faces` (with the 512 float32
embedding), `face_rejections`. A Library made before faces existed gets the columns, tables and indexes when it starts;
test/upgrade.test.ts runs that path. `GET /api/people`, `PATCH /api/people/{id}`, `POST /api/people/{id}/merge`,
`GET /api/people/{id}/faces`, `PATCH /api/faces[/{id}]` (editor or owner), `GET /face/<id>` (crops), `GET /api/photos?people=1,2&mode=all|any`.
The alarm's work loop: after the sync and clean-up steps it runs thumbnail and metadata units concurrently (one thumbnail
batch in flight, four metadata lanes) until `workBudgetMs` (20 s) is spent, nothing is left or a step fails.
