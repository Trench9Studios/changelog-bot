-- D1 schema for the Trench 9 changelog bot.
-- Apply with: npm run db:init        (remote)
--             npm run db:init:local  (local, for `wrangler dev`)
--
-- Three tables, all of them earning their keep:
--   projects    one row per project: where it posts, what it looks like
--   deliveries  GitHub delivery GUIDs, so a webhook retry is not a second post
--   posts       the claim/commit record for every entry, unique per entry

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id              TEXT PRIMARY KEY,               -- slug, e.g. "signal-drift"
  display_name    TEXT NOT NULL,                  -- "Signal Drift"
  repo            TEXT,                           -- "owner/name", NULL for manual
  repo_linked_at  TEXT,                           -- when the current repo was linked (catch-up cutoff)
  source          TEXT NOT NULL DEFAULT 'github_releases'
                  CHECK (source IN ('github_releases', 'manual')),
  channel_id      TEXT NOT NULL,                  -- Discord channel snowflake
  color           INTEGER NOT NULL,               -- 0xRRGGBB as a decimal integer
  icon_url        TEXT,
  ping_role_id    TEXT,
  degraded_reason TEXT,                           -- e.g. "404 unknown channel"
  last_post_at    TEXT,
  last_error_at   TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One repo can only feed one channel. Catches copy-paste mistakes at link time.
CREATE UNIQUE INDEX IF NOT EXISTS projects_repo
  ON projects(repo) WHERE repo IS NOT NULL;

CREATE TABLE IF NOT EXISTS deliveries (
  delivery_id TEXT PRIMARY KEY,                   -- X-GitHub-Delivery GUID
  event       TEXT NOT NULL,                      -- "release"
  action      TEXT,                               -- "published" | "released"
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entry_key  TEXT NOT NULL,                       -- "release:123456789" | "manual:0.9.5"
  version    TEXT NOT NULL,
  title      TEXT NOT NULL,
  entry_url  TEXT,
  channel_id TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'claimed'
             CHECK (state IN ('claimed', 'posted', 'failed')),
  message_id TEXT,                                -- Discord message, set on success
  error      TEXT,                                -- last error, set on failure
  claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
  posted_at  TEXT,
  UNIQUE (project_id, entry_key)                  -- the double-post guard
);

CREATE INDEX IF NOT EXISTS posts_recent
  ON posts(project_id, posted_at DESC);
