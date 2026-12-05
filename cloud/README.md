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
