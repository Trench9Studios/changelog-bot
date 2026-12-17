/**
 * Scheduled catch-up: missed GitHub releases are found through the GitHub API
 * and posted once through the same claim/commit path as webhooks.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { catchUpReleases } from "../src/catchup.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/index.ts";
import { linkProject } from "../src/store.ts";
import { makeTestDb } from "./d1-helper.ts";
import type { TestDb } from "./d1-helper.ts";

const DISCORD_TOKEN = "test-bot-token";
const GITHUB_TOKEN = "test-github-token";
const ALPHA_CHANNEL = "1180000000000000001";
const BETA_CHANNEL = "1180000000000000002";
const MANUAL_CHANNEL = "1180000000000000003";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface ReleaseOptions {
  id: number;
  version: string;
  publishedAt: string;
  draft?: boolean;
  prerelease?: boolean;
}

function release(options: ReleaseOptions): Record<string, unknown> {
  return {
    id: options.id,
    tag_name: `v${options.version}`,
    name: `Version ${options.version}`,
    body: `Summary for ${options.version}.\n\n### Fixed\n- A bug.`,
    html_url: `https://github.com/Trench9Studios/alpha/releases/tag/v${options.version}`,
    published_at: options.publishedAt,
    created_at: options.publishedAt,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? false,
    assets: [],
  };
}

function seededDb(): TestDb {
  const testDb = makeTestDb();
  const insert = testDb.raw.prepare(
    `INSERT INTO projects (id, display_name, repo, repo_linked_at, source, channel_id, color, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    "alpha",
    "Alpha",
    "Trench9Studios/alpha",
    "2026-12-17 17:00:00",
    "github_releases",
    ALPHA_CHANNEL,
    5793266,
    "2026-12-17 17:00:00",
  );
  insert.run(
    "beta",
    "Beta",
    "Trench9Studios/beta",
    "2026-12-17 17:00:00",
    "github_releases",
    BETA_CHANNEL,
    5793266,
    "2026-12-17 17:00:00",
  );
  insert.run(
    "manual",
    "Manual",
    null,
    null,
    "manual",
    MANUAL_CHANNEL,
    5793266,
    "2026-12-17 17:00:00",
  );
  return testDb;
}

function envFor(db: D1Database, githubToken = GITHUB_TOKEN): Env {
  return {
    DISCORD_PUBLIC_KEY: "0".repeat(64),
    DISCORD_APPLICATION_ID: "1180000000000000000",
    DISCORD_TOKEN,
    GITHUB_WEBHOOK_SECRETS: "test-webhook-secret",
    GITHUB_TOKEN: githubToken,
    DB: db,
  };
}

/** Swaps global fetch and console for a recorder while `work` runs. */
async function withFetch<T>(
  respond: (call: Call) => Response | Promise<Response>,
  work: () => Promise<T>,
): Promise<{ result: T; calls: Call[]; logs: Array<Record<string, unknown>> }> {
  const calls: Call[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args: unknown[]) => {
    for (const arg of args) {
      try {
        logs.push(JSON.parse(String(arg)) as Record<string, unknown>);
      } catch {
        // ignore non-JSON lines
      }
    }
  };
  console.error = console.log;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}) },
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : null,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  try {
    return { result: await work(), calls, logs };
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realError;
  }
}

/** Fake GitHub releases endpoint plus a Discord message endpoint. */
function api(
  releases: Record<string, unknown[] | { status: number; body: unknown }>,
  discordStatus = 200,
): (call: Call) => Response {
  return (call) => {
    if (call.url.startsWith("https://api.github.com/")) {
      const path = new URL(call.url).pathname;
      const entry = releases[path] ?? [];
      if (Array.isArray(entry)) return Response.json(entry);
      return Response.json(entry.body, { status: entry.status });
    }
    if (call.url.startsWith("https://discord.com/api/v10/channels/")) {
      if (discordStatus !== 200) {
        return Response.json({ code: 50001, message: "Missing Access" }, { status: discordStatus });
      }
      return Response.json({ id: `message-${call.url.split("/")[6]}-${Date.now()}` });
    }
    throw new Error(`Unexpected fetch: ${call.url}`);
  };
}

test("catch-up skips when GITHUB_TOKEN is missing and makes no request", async () => {
  const { db } = seededDb();
  const { result, calls, logs } = await withFetch(
    () => {
      throw new Error("fetch must not be called");
    },
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN: "" }),
  );

  assert.deepEqual(result, {
    projects: 0,
    releases: 0,
    posted: 0,
    deduped: 0,
    skipped: 0,
    failed: 0,
    errors: 0,
  });
  assert.equal(calls.length, 0);
  assert.equal(logs.find((log) => log.event === "catchup.skipped")?.reason, "missing_github_token");
});

test("catch-up posts missed releases oldest first, skips old drafts and dedupes posted ones", async () => {
  const { db, raw } = seededDb();
  raw
    .prepare(
      `INSERT INTO projects (id, display_name, repo, repo_linked_at, source, channel_id, color, created_at, degraded_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "gamma",
      "Gamma",
      "Trench9Studios/gamma",
      "2026-12-17 17:00:00",
      "github_releases",
      "1180000000000000004",
      5793266,
      "2026-12-17 17:00:00",
      "403 missing access",
    );
  raw
    .prepare(
      `INSERT INTO posts (project_id, entry_key, version, title, entry_url, channel_id, state, message_id, posted_at)
       VALUES ('alpha', 'release:14', '0.9.5', 'Already posted', NULL, ?, 'posted', 'old-message', datetime('now'))`,
    )
    .run(ALPHA_CHANNEL);

  const releases = {
    "/repos/Trench9Studios/alpha/releases": [
      release({ id: 13, version: "1.0.1", publishedAt: "2026-12-17T19:00:00Z", prerelease: true }),
      release({ id: 12, version: "1.0.0", publishedAt: "2026-12-17T18:00:00Z" }),
      release({ id: 14, version: "0.9.5", publishedAt: "2026-12-17T17:30:00Z" }),
      release({ id: 11, version: "0.9.1", publishedAt: "2026-12-17T17:05:00Z", draft: true }),
      release({ id: 15, version: "0.9.9", publishedAt: "2026-12-17T17:00:00Z" }),
      release({ id: 10, version: "0.9.0", publishedAt: "2026-12-17T16:59:59Z" }),
    ],
    "/repos/Trench9Studios/beta/releases": [
      release({ id: 20, version: "0.1.0", publishedAt: "2026-12-17T20:00:00Z" }),
    ],
  };

  let discordCount = 0;
  const { result, calls, logs } = await withFetch(
    (call) => {
      if (call.url.startsWith("https://discord.com/api/v10/channels/")) {
        discordCount += 1;
        return Response.json({ id: `message-${discordCount}` });
      }
      return api(releases)(call);
    },
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN }),
  );

  const githubCalls = calls.filter((call) => call.url.startsWith("https://api.github.com/"));
  assert.deepEqual(
    githubCalls.map((call) => call.url),
    [
      "https://api.github.com/repos/Trench9Studios/alpha/releases?per_page=100",
      "https://api.github.com/repos/Trench9Studios/beta/releases?per_page=100",
    ],
  );
  for (const call of githubCalls) {
    assert.equal(call.headers.authorization, `Bearer ${GITHUB_TOKEN}`);
    assert.equal(call.headers.accept, "application/vnd.github+json");
  }

  const discordCalls = calls.filter((call) => call.url.startsWith("https://discord.com/"));
  assert.deepEqual(
    discordCalls.map((call) => call.url),
    [
      `https://discord.com/api/v10/channels/${ALPHA_CHANNEL}/messages`,
      `https://discord.com/api/v10/channels/${ALPHA_CHANNEL}/messages`,
      `https://discord.com/api/v10/channels/${ALPHA_CHANNEL}/messages`,
      `https://discord.com/api/v10/channels/${BETA_CHANNEL}/messages`,
    ],
  );
  assert.deepEqual(
    discordCalls.map((call) => {
      const body = call.body as { embeds: Array<{ title: string }> };
      return body.embeds[0].title;
    }),
    [
      "Version 0.9.9 · v0.9.9",
      "Version 1.0.0 · v1.0.0",
      "Version 1.0.1 · v1.0.1",
      "Version 0.1.0 · v0.1.0",
    ],
  );
  assert.equal(discordCalls[0].headers.authorization, `Bot ${DISCORD_TOKEN}`);

  const postRows = raw
    .prepare("SELECT project_id, entry_key, state, message_id FROM posts ORDER BY project_id, entry_key")
    .all() as Array<{ project_id: string; entry_key: string; state: string; message_id: string | null }>;
  assert.deepEqual(
    postRows.map((row) => ({ ...row })),
    [
      { project_id: "alpha", entry_key: "release:12", state: "posted", message_id: "message-2" },
      { project_id: "alpha", entry_key: "release:13", state: "posted", message_id: "message-3" },
      { project_id: "alpha", entry_key: "release:14", state: "posted", message_id: "old-message" },
      { project_id: "alpha", entry_key: "release:15", state: "posted", message_id: "message-1" },
      { project_id: "beta", entry_key: "release:20", state: "posted", message_id: "message-4" },
    ],
  );
  assert.equal(
    (raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE entry_key IN ('release:10', 'release:11')").get() as { n: number }).n,
    0,
  );

  assert.deepEqual(result, {
    projects: 2,
    releases: 5,
    posted: 4,
    deduped: 1,
    skipped: 0,
    failed: 0,
    errors: 0,
  });
  const sentLogs = logs.filter((log) => log.event === "post.sent");
  assert.equal(sentLogs.length, 4);
  assert.ok(sentLogs.every((log) => log.via === "catchup"));
  assert.equal(logs.filter((log) => log.event === "post.deduped").length, 1);
  const done = logs.find((log) => log.event === "catchup.done");
  assert.equal(done?.posted, 4);
  assert.equal(done?.deduped, 1);
});

test("a GitHub API error is logged and the next project is still checked", async () => {
  const { db } = seededDb();
  const releases = {
    "/repos/Trench9Studios/alpha/releases": { status: 404, body: { message: "Not Found" } },
    "/repos/Trench9Studios/beta/releases": [
      release({ id: 30, version: "2.0.0", publishedAt: "2026-12-17T18:00:00Z" }),
    ],
  };
  const { result, calls, logs } = await withFetch(
    (call) => api(releases)(call),
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN }),
  );

  assert.equal(result.projects, 2);
  assert.equal(result.posted, 1);
  assert.equal(result.errors, 1);
  assert.equal(calls.filter((call) => call.url.startsWith("https://discord.com/")).length, 1);
  const failed = logs.find((log) => log.event === "catchup.fetch_failed");
  assert.equal(failed?.project, "alpha");
  assert.equal(failed?.repository, "Trench9Studios/alpha");
  assert.equal(failed?.status, 404);
  assert.equal(failed?.error, "Not Found");
});

test("a failed Discord post degrades the project and stops that project's backlog", async () => {
  const { db, raw } = seededDb();
  const releases = {
    "/repos/Trench9Studios/alpha/releases": [
      release({ id: 41, version: "0.2.0", publishedAt: "2026-12-17T19:00:00Z" }),
      release({ id: 40, version: "0.1.0", publishedAt: "2026-12-17T18:00:00Z" }),
    ],
    "/repos/Trench9Studios/beta/releases": [],
  };
  const { result, calls, logs } = await withFetch(
    (call) => api(releases, 403)(call),
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN }),
  );

  assert.equal(result.failed, 1);
  assert.equal(result.posted, 0);
  assert.equal(calls.filter((call) => call.url.startsWith("https://discord.com/")).length, 1);
  const failedRow = raw
    .prepare("SELECT state, error FROM posts WHERE project_id = 'alpha' AND entry_key = 'release:40'")
    .get() as { state: string; error: string };
  assert.equal(failedRow.state, "failed");
  assert.match(failedRow.error, /403/);
  assert.equal(
    (raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE entry_key = 'release:41'").get() as { n: number }).n,
    0,
  );
  const project = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = 'alpha'")
    .get() as { degraded_reason: string | null };
  assert.equal(project.degraded_reason, "403 missing access");
  assert.ok(logs.some((log) => log.event === "project.degraded"));
});

test("a degraded project is skipped without calling GitHub", async () => {
  const { db, raw } = seededDb();
  raw.prepare("UPDATE projects SET degraded_reason = '404 unknown channel' WHERE id = 'alpha'").run();
  const { result, calls } = await withFetch(
    (call) => api({})(call),
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN }),
  );

  assert.equal(result.projects, 1);
  const githubCalls = calls.filter((call) => call.url.startsWith("https://api.github.com/"));
  assert.equal(githubCalls.length, 1);
  assert.ok(githubCalls[0].url.includes("/repos/Trench9Studios/beta/releases"));
});

test("a permanent 400 failure is parked and not retried every run", async () => {
  const { db, raw } = seededDb();
  raw
    .prepare(
      `INSERT INTO posts (project_id, entry_key, version, title, entry_url, channel_id, state, error)
       VALUES ('alpha', 'release:60', '0.1.0', 'Old entry', NULL, ?, 'failed', '400 Invalid Form Body')`,
    )
    .run(ALPHA_CHANNEL);
  const releases = {
    "/repos/Trench9Studios/alpha/releases": [
      release({ id: 60, version: "0.1.0", publishedAt: "2026-12-17T18:00:00Z" }),
    ],
    "/repos/Trench9Studios/beta/releases": [],
  };
  const { result, calls } = await withFetch(
    (call) => api(releases)(call),
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN }),
  );

  assert.equal(result.skipped, 1);
  assert.equal(result.posted, 0);
  assert.equal(calls.filter((call) => call.url.startsWith("https://discord.com/")).length, 0);
  const row = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = 'release:60'")
    .get() as { state: string; error: string };
  assert.equal(row.state, "failed");
  assert.equal(row.error, "400 Invalid Form Body");
});

test("linking an old manual project to a repo does not backfill old releases", async () => {
  const { db, raw } = seededDb();
  raw
    .prepare(
      `INSERT INTO projects (id, display_name, repo, source, channel_id, color, created_at)
       VALUES ('late', 'Late', NULL, 'manual', '1180000000000000005', 5793266, '2026-01-01 00:00:00')`,
    )
    .run();
  await linkProject(db, {
    id: "late",
    displayName: "Late",
    repo: "Trench9Studios/late",
    source: "github_releases",
    channelId: "1180000000000000005",
    color: 5793266,
    iconUrl: null,
  });
  const linked = raw
    .prepare("SELECT repo_linked_at FROM projects WHERE id = 'late'")
    .get() as { repo_linked_at: string | null };
  assert.ok(linked.repo_linked_at);
  assert.notEqual(linked.repo_linked_at, "2026-01-01 00:00:00");

  const releases = {
    "/repos/Trench9Studios/alpha/releases": [],
    "/repos/Trench9Studios/beta/releases": [],
    "/repos/Trench9Studios/late/releases": [
      release({ id: 70, version: "0.5.0", publishedAt: "2026-06-01T00:00:00Z" }),
    ],
  };
  const { result, calls } = await withFetch(
    (call) => api(releases)(call),
    () => catchUpReleases({ DB: db, DISCORD_TOKEN, GITHUB_TOKEN }),
  );

  assert.equal(result.releases, 0);
  assert.equal(calls.filter((call) => call.url.startsWith("https://discord.com/")).length, 0);
  assert.equal(
    (raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE entry_key = 'release:70'").get() as { n: number }).n,
    0,
  );
});

test("the Worker scheduled handler runs catch-up", async () => {
  const { db, raw } = seededDb();
  const releases = {
    "/repos/Trench9Studios/alpha/releases": [
      release({ id: 50, version: "3.0.0", publishedAt: "2026-12-17T18:00:00Z" }),
    ],
    "/repos/Trench9Studios/beta/releases": [],
  };
  const { result, calls } = await withFetch(
    (call) => api(releases)(call),
    async () => {
      await worker.scheduled!(
        {} as ScheduledController,
        envFor(db),
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
      );
      return true;
    },
  );

  assert.equal(result, true);
  assert.equal(calls.filter((call) => call.url.startsWith("https://discord.com/")).length, 1);
  const row = raw
    .prepare("SELECT state FROM posts WHERE entry_key = 'release:50'")
    .get() as { state: string };
  assert.equal(row.state, "posted");
});

test("wrangler.toml enables the 15-minute cron trigger", () => {
  const config = readFileSync(join(import.meta.dirname, "..", "wrangler.toml"), "utf8");
  assert.ok(config.includes("[triggers]"));
  assert.ok(config.includes('crons = ["*/15 * * * *"]'));
});
