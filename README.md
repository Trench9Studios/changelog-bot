# Trench 9 changelog bot

A Discord bot that posts changelogs for Trench 9 Studios projects as one rich
embed per release, routed to that project's own channel.

**Status: steps 1–6 of six** (build order in the "Changelog Bot — Plan" artifact).
`/interactions` verifies Discord's Ed25519 signature, answers the `PING`
handshake and runs the five `/changelog` commands (`post`, `preview`, `list`,
`link`, `ping-role`), all requiring Manage Server. `src/entry.ts` turns a
GitHub release body into a schema-valid entry; `src/embed.ts` renders an entry
plus its project into the exact Discord message payload, with the §3 caps and
truncation ladder; `POST /webhooks/github` verifies GitHub's HMAC, claims the
entry in D1 and posts it through the Discord REST API with 429/5xx retry rules.
Failure paths are finished too: a degraded channel (404/403) sets
`degraded_reason` and logs one line with no retry loop; a 400 logs
`embed.invalid` with the violating field; a 401 logs `discord.unauthorized` and
stops; a 429 waits and retries once; 5xx and network errors get three attempts
with 250 ms then 1 s backoff. A scheduled check runs every 15 minutes and posts
GitHub releases that missed their webhook while the Worker or GitHub was
down.

## Shape of the thing

A single Cloudflare Worker with two HTTP routes, one cron trigger and no gateway
connection. It runs on Cloudflare, not on a local PC, so it stays online when
your computer restarts; no Windows service is needed.

| Route / trigger         | Called by       | Verifies                           | State                          |
| ----------------------- | --------------- | ---------------------------------- | ------------------------------ |
| `POST /interactions`    | Discord         | `X-Signature-Ed25519` (public key) | PING + the five /changelog commands |
| `POST /webhooks/github` | GitHub releases | `X-Hub-Signature-256` (HMAC secret) | done: claim, post, dedupe      |
| Cron every 15 minutes   | Cloudflare      | —                                  | done: catch-up for missed releases |
| `GET /health`           | you             | —                                  | done                           |

Changelog entries come from GitHub Releases. Publishing a release will fire the
webhook, the Worker renders an embed and posts it to the project's channel with
the bot token. If a webhook is missed, the cron catch-up finds the release in
the GitHub API and posts it through the same dedupe path.

## Layout

```
wrangler.toml                  Worker config: public vars, D1 binding
.dev.vars.example              the secrets, names only (copy to .dev.vars)
config/projects.example.json   example project -> channel mappings
schema/db.sql                  D1: projects, deliveries, posts
schema/entry.schema.json       the normalised changelog entry
schema/project.schema.json     the project record
examples/entry.json            one real entry
examples/release.json          the release payload that produces it
examples/release-body.md       how to write a release body
examples/embed-payload.json    what that entry sends to Discord, byte for byte

src/index.ts                   router, /interactions, PING, /health, scheduled handler
src/catchup.ts                 cron catch-up for releases with no webhook
src/posting.ts                 shared claim/render/post path for webhook and catch-up
src/github/releases.ts         GitHub Releases API reader for catch-up
src/discord/verify.ts          Ed25519 check for /interactions
src/entry.ts                   release body -> entry, plus entryFromRelease()
scripts/smoke-interactions.mjs local PING/signature proof, throwaway keypair
scripts/register-commands.mjs  `npm run register`: guild-scoped command registration
test/entry.test.ts             parser acceptance tests
test/embed.test.ts             renderer acceptance tests (caps, ladder, exact payload)
test/github-verify.test.ts     HMAC check tests
test/discord-rest.test.ts      REST retry and no-retry tests
test/store.test.ts             claim/commit tests against real SQLite
test/webhook.test.ts           /webhooks/github flow: post once, dedupe, failures
test/catchup.test.ts           cron catch-up: missed, old, draft, deduped and failed releases
test/commands.test.ts          the five /changelog commands and registration
test/failures.test.ts          failure-to-log and degraded-reason mapping
test/d1-helper.ts              in-memory SQLite behind a D1-shaped wrapper (tests only)

src/embed.ts                   entry + project -> message payload, with caps
src/github/verify.ts           HMAC check for /webhooks/github
src/store.ts                   D1 project lookup, deliveries, claim/commit for posts
src/discord/rest.ts            authenticated calls, 429/5xx retry
src/log.ts                     one-line JSON event log
src/failures.ts                failed send -> degraded reason and one log line
src/commands.ts                /changelog post | preview | list | link | ping-role + registration
```

## Run it

Requires Node 22 or newer and a free Cloudflare account.

```bash
npm install
npm run dev                      # http://127.0.0.1:8787/health
```

Without a `DISCORD_PUBLIC_KEY` set, `/interactions` answers 401 to everything —
which is correct: unsigned requests are not from Discord.

## Prove it works

```bash
npm test        # parser and renderer: release-body.md -> entry.json, entry.json -> embed-payload.json
npm run smoke   # the handshake: PING and four rejections against wrangler dev
```

`npm run smoke` generates a throwaway Ed25519 key pair, starts `wrangler dev`
with that public key, signs its own requests and checks six outcomes: a valid
`PING` gets `{"type": 1}`, a tampered body, a stranger's signature and missing
headers all get 401, `GET` gets 405, and a valid signed command gets an
ephemeral permission-denied answer. Nothing leaves the machine and no token is
involved.

## First-time deploy

The live Worker is `trench9-changelog`, served on
`https://discbot.trench9studios.com` (custom domain) and
`https://trench9-changelog.trench9studios.workers.dev`. Its public values
(Discord public key, application ID and D1 database id) are in `wrangler.toml`
and committed, so a fresh checkout deploys the same bindings.

```bash
npx wrangler login
npx wrangler d1 create trench9-changelog        # copy database_id into wrangler.toml
npm run db:init                                 # apply schema/db.sql
cp .dev.vars.example .dev.vars                  # fill in the real values
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put GITHUB_WEBHOOK_SECRETS
npx wrangler secret put GITHUB_TOKEN       # read-only Contents access for private repos
# DISCORD_PUBLIC_KEY and DISCORD_APPLICATION_ID go in wrangler.toml [vars]
npm run deploy
```

Then set the Interactions Endpoint URL to
`https://discbot.trench9studios.com/interactions` (or
`https://<worker>.workers.dev/interactions`) in the Developer Portal and confirm
Discord accepts it. That is the step 1 acceptance check, end to end.

## Catch-up after downtime

`wrangler.toml` enables a cron trigger (`*/15 * * * *`). Each run reads up to
100 newest releases for every linked GitHub project through the GitHub API and
posts any non-draft release published at or after the repo was linked
(`projects.repo_linked_at`) that is not already `posted` in `posts`. It posts
oldest first, skips degraded projects and releases older than the repo link,
and uses the same claim / commit guard as the webhook, so a late webhook and
the catch-up cannot double post. Permanent 400 failures stay parked; transient
failures can be retried on the next run. The check needs `GITHUB_TOKEN`: a
fine-grained token with **Contents: Read-only** for the linked private repos (a
classic token with `repo` scope also works). Without the secret the cron logs
`catchup.skipped` and does nothing. Existing databases need
`schema/migrations/0001_repo_linked_at.sql` before deploying this version.

Register the slash commands in the server (guild-scoped, so they appear at once):

```bash
DISCORD_TOKEN=... DISCORD_APPLICATION_ID=... DISCORD_GUILD_ID=... npm run register
```

## Limits this repo already encodes

- Summary ≤ 280 chars, bullets ≤ 200 chars, ≤ 12 bullets per section, ≤ 100 char
  title — all under Discord's 4096 / 1024 / 25-field / 256 caps on purpose.
  `test/entry.test.ts` pins the truncation behaviour.
- One entry = one message with one embed, so the 6000-character combined cap is
  never approached and the 10-embeds-per-message limit is irrelevant.
- `posts` has `UNIQUE (project_id, entry_key)`; `deliveries` has the GitHub
  delivery GUID as its primary key. Those two are the double-post guard.

## Not here, deliberately

No dashboard, no web UI, no backfill of releases older than a project link, no
cross-posting to other platforms, no gateway connection (so the bot has no
online presence in the member list). Adding any of those is a plan change first.
