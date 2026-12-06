# Trench 9 changelog bot

A Discord bot that posts changelogs for Trench 9 Studios projects as one rich
embed per release, routed to that project's own channel.

**Status: skeleton only.** This commit is configuration, schema and examples.
There is no bot logic yet — `src/index.ts` is a stub that answers `/health` and
returns 501 everywhere else. The design it implements is in the plan artifact
"Changelog Bot — Plan".

## Shape of the thing

A single Cloudflare Worker with two HTTP routes and no gateway connection:

| Route                   | Called by        | Verifies                            |
| ----------------------- | ---------------- | ----------------------------------- |
| `POST /interactions`    | Discord          | `X-Signature-Ed25519` (public key)  |
| `POST /webhooks/github` | GitHub releases  | `X-Hub-Signature-256` (HMAC secret) |
| `GET /health`           | you              | —                                   |

Changelog entries come from GitHub Releases. Publishing a release fires the
webhook, the Worker renders an embed and posts it to the project's channel with
the bot token. `/changelog` slash commands cover preview, manual posting,
listing and project setup.

## Layout

```
wrangler.toml              Worker config: public vars, D1 binding
.dev.vars.example          the two secrets, names only (copy to .dev.vars)
config/projects.example.json   example project -> channel mappings
schema/db.sql              D1: projects, deliveries, posts
schema/entry.schema.json   the normalised changelog entry
schema/project.schema.json the project record
examples/entry.json        one real entry
examples/embed-payload.json    exactly what that entry sends to Discord
examples/release-body.md   how to write a release body

src/index.ts               STUB. Implementation lands here:
src/index.ts               router, signature verification, health
src/discord/verify.ts      Ed25519 check for /interactions
src/discord/rest.ts        authenticated calls, 429/5xx retry + backoff
src/github/verify.ts       HMAC-SHA256 check for /webhooks/github
src/entry.ts               release payload -> entry (### section parsing)
src/embed.ts               entry + project -> embed payload, with caps
src/store.ts               D1 reads/writes, claim/commit for posts
src/commands.ts            /changelog post | preview | list | link | ping-role
```

## Run it

Requires Node 22 or newer and a free Cloudflare account.

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in nothing yet; the stub needs no secrets
npm run typecheck
npm run dev                      # http://127.0.0.1:8787/health
```

First-time deploy:

```bash
npx wrangler login
npx wrangler d1 create trench9-changelog        # copy database_id into wrangler.toml
npm run db:init                                 # apply schema/db.sql
cp .dev.vars.example .dev.vars                  # fill in the real values
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put GITHUB_WEBHOOK_SECRETS
# DISCORD_PUBLIC_KEY and DISCORD_APPLICATION_ID go in wrangler.toml [vars]
npm run deploy
```

Then set the Interactions Endpoint URL to `https://<worker>.workers.dev/interactions`
in the Developer Portal and confirm Discord accepts it.

## Limits this skeleton already encodes

- Summary ≤ 280 chars, bullets ≤ 200 chars, ≤ 12 bullets per section, ≤ 100 char
  title — all under Discord's 4096 / 1024 / 25-field / 256 caps on purpose.
- One entry = one message with one embed, so the 6000-character combined cap is
  never approached and the 10-embeds-per-message limit is irrelevant.
- `posts` has `UNIQUE (project_id, entry_key)`; `deliveries` has the GitHub
  delivery GUID as its primary key. Those two are the double-post guard.

## Not here, deliberately

No dashboard, no web UI, no backfill of old releases, no scheduling, no
cross-posting to other platforms, no gateway connection (so the bot has no
online presence in the member list). Adding any of those is a plan change first.
