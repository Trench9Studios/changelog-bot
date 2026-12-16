/**
 * Step 4: POST /webhooks/github end to end, with real SQLite behind the D1
 * binding and a fake Discord REST endpoint (global fetch is swapped per test).
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.ts";
import type { Env } from "../src/index.ts";
import { makeTestDb } from "./d1-helper.ts";
import type { TestDb } from "./d1-helper.ts";

function read(relativePath: string): string {
  return readFileSync(join(import.meta.dirname, "..", relativePath), "utf8");
}

const SECRET = "test-webhook-secret";
const TOKEN = "test-bot-token";

function releasePayload(): Record<string, unknown> {
  const release = JSON.parse(read("examples/release.json")) as Record<string, unknown>;
  release.body = read("examples/release-body.md");
  return { action: "published", release, repository: { full_name: "trench9studios/signal-drift" } };
}

function signedRequest(
  event: string,
  payload: unknown,
  options: { delivery?: string; secret?: string; method?: string } = {},
): Request {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", options.secret ?? SECRET).update(body).digest("hex");
  return new Request("https://worker.example/webhooks/github", {
    method: options.method ?? "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": options.delivery ?? "delivery-1",
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body: options.method === "GET" ? undefined : body,
  });
}

function seededDb(): TestDb {
  const testDb = makeTestDb();
  testDb.raw
    .prepare(
      `INSERT INTO projects (id, display_name, repo, source, channel_id, color, icon_url, ping_role_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "signal-drift",
      "Signal Drift",
      "trench9studios/signal-drift",
      "github_releases",
      "1180000000000000001",
      3381759,
      "https://raw.githubusercontent.com/trench9studios/signal-drift/main/.github/icon-256.png",
      "1180000000000000002",
    );
  return testDb;
}

function envFor(db: D1Database): Env {
  return {
    DISCORD_PUBLIC_KEY: "0".repeat(64),
    DISCORD_APPLICATION_ID: "1180000000000000000",
    DISCORD_TOKEN: TOKEN,
    GITHUB_WEBHOOK_SECRETS: `${SECRET}, rotatable-second-secret`,
    DB: db,
  };
}

interface SentCall {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Log events that are not the normal request flow: what is left is the failure line(s). */
function failureEvents(events: string[]): string[] {
  const flow = new Set([
    "webhook.received",
    "webhook.unmapped",
    "post.deduped",
    "post.sent",
    "embed.trimmed",
  ]);
  return events.filter((event) => !flow.has(event));
}

const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;

/** Swaps global fetch for a recorder; returns the calls and the captured log lines. */
async function run(
  request: Request,
  env: Env,
  respond: (call: SentCall) => Response,
): Promise<{
  status: number;
  body: Record<string, unknown>;
  calls: SentCall[];
  events: string[];
  logs: Array<Record<string, unknown>>;
}> {
  const calls: SentCall[] = [];
  const events: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  console.log = (...args: unknown[]) => {
    for (const arg of args) {
      try {
        const parsed = JSON.parse(String(arg)) as Record<string, unknown>;
        logs.push(parsed);
        events.push(String(parsed.event));
      } catch {
        // ignore non-JSON lines
      }
    }
  };
  console.error = console.log;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: SentCall = {
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  try {
    const response = await worker.fetch(request, env);
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // plain-text answers (401 and friends) keep an empty body
    }
    return { status: response.status, body, calls, events, logs };
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realError;
  }
}

test("a published release posts the exact embed once to the mapped channel", async () => {
  const { db, raw } = seededDb();
  const env = envFor(db);
  const expected = JSON.parse(read("examples/embed-payload.json")) as {
    embeds: unknown[];
  };

  const result = await run(signedRequest("release", releasePayload()), env, () =>
    Response.json({ id: "1180000000000000999" }),
  );

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "sent");
  assert.equal(result.body.message_id, "1180000000000000999");
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].url, "https://discord.com/api/v10/channels/1180000000000000001/messages");
  assert.equal(result.calls[0].headers.authorization, `Bot ${TOKEN}`);
  assert.deepEqual((result.calls[0].body as { embeds: unknown[] }).embeds, expected.embeds);
  assert.ok(result.events.includes("webhook.received"));
  assert.ok(result.events.includes("post.sent"));

  const row = raw
    .prepare("SELECT state, message_id, version FROM posts WHERE entry_key = ?")
    .get("release:214312345") as { state: string; message_id: string; version: string };
  assert.deepEqual({ ...row }, { state: "posted", message_id: "1180000000000000999", version: "0.9.4" });
  const project = raw
    .prepare("SELECT last_post_at FROM projects WHERE id = ?")
    .get("signal-drift") as { last_post_at: string | null };
  assert.ok(project.last_post_at);
});

test("a redelivery of the same GUID and a new delivery of the same release post nothing", async () => {
  const { db, raw } = seededDb();
  const env = envFor(db);
  const payload = releasePayload();

  // Both deliveries live in one fetch stub run: the first posts, the rest dedupe.
  const calls: SentCall[] = [];
  const events: string[] = [];
  console.log = (line: unknown) => {
    events.push(String((JSON.parse(String(line)) as { event?: unknown }).event));
  };
  console.error = console.log;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
    });
    return Response.json({ id: "m-first" });
  }) as typeof fetch;
  try {
    const first = await worker.fetch(signedRequest("release", payload, { delivery: "guid-a" }), env);
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { status: string }).status, "sent");

    // Same delivery GUID, same release (a GitHub redelivery).
    const retry = await worker.fetch(signedRequest("release", payload, { delivery: "guid-a" }), env);
    assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as { status: string }).status, "deduped");

    // New delivery GUID, same release id (e.g. published then released).
    const again = await worker.fetch(signedRequest("release", payload, { delivery: "guid-b" }), env);
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { status: string }).status, "deduped");

    // A different release id for the same project would post; claimPost allows it.
    assert.equal(calls.length, 1);
    assert.ok(events.includes("post.deduped"));
    const rows = raw.prepare("SELECT COUNT(*) AS n FROM posts").get() as { n: number };
    assert.equal(rows.n, 1);
    const deliveries = raw.prepare("SELECT COUNT(*) AS n FROM deliveries").get() as { n: number };
    assert.equal(deliveries.n, 2);
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realError;
  }
});

test("a bad signature is 401 and touches nothing", async () => {
  const { db, raw } = seededDb();
  const result = await run(
    signedRequest("release", releasePayload(), { secret: "wrong-secret" }),
    envFor(db),
    () => Response.json({ id: "should-not-happen" }),
  );
  assert.equal(result.status, 401);
  assert.equal(result.calls.length, 0);
  const posts = raw.prepare("SELECT COUNT(*) AS n FROM posts").get() as { n: number };
  assert.equal(posts.n, 0);
});

test("ping, other events and other release actions are 200 and post nothing", async () => {
  const { db, raw } = seededDb();
  const env = envFor(db);

  const ping = await run(signedRequest("ping", { zen: "hello" }), env, () => {
    throw new Error("Discord must not be called");
  });
  assert.equal(ping.status, 200);
  assert.equal(ping.body.event, "ping");

  const push = await run(signedRequest("push", { ref: "refs/heads/main" }), env, () => {
    throw new Error("Discord must not be called");
  });
  assert.equal(push.status, 200);
  assert.equal(push.body.ignored, "event");

  const edited = releasePayload();
  edited.action = "edited";
  const edit = await run(signedRequest("release", edited, { delivery: "guid-edit" }), env, () => {
    throw new Error("Discord must not be called");
  });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.ignored, "action");

  const posts = raw.prepare("SELECT COUNT(*) AS n FROM posts").get() as { n: number };
  assert.equal(posts.n, 0);
});

test("an unmapped repository is 200 and posts nothing", async () => {
  const { db } = seededDb();
  const payload = releasePayload();
  payload.repository = { full_name: "someone/unknown-repo" };

  const result = await run(signedRequest("release", payload), envFor(db), () => {
    throw new Error("Discord must not be called");
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.ignored, "unmapped");
  assert.ok(result.events.includes("webhook.unmapped"));
});

test("a 404 from Discord marks the project degraded, and a retry can still post", async () => {
  const { db, raw } = seededDb();
  const env = envFor(db);
  const payload = releasePayload();

  // First attempt: channel deleted (404, code 10003).
  const failed = await run(signedRequest("release", payload, { delivery: "guid-retry" }), env, () =>
    Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 }),
  );
  assert.equal(failed.status, 500);
  assert.equal(failed.calls.length, 1); // no retry loop on 404
  // One log line for a degraded channel.
  assert.deepEqual(failureEvents(failed.events), ["project.degraded"]);
  assert.equal(
    failed.logs.find((log) => log.event === "project.degraded")?.reason,
    "404 unknown channel",
  );

  const failedRow = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = ?")
    .get("release:214312345") as { state: string; error: string };
  assert.equal(failedRow.state, "failed");
  assert.match(failedRow.error, /404/);
  const degraded = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = ?")
    .get("signal-drift") as { degraded_reason: string | null };
  assert.equal(degraded.degraded_reason, "404 unknown channel");

  // GitHub redelivers the same GUID; the channel is fixed now.
  const retried = await run(
    signedRequest("release", payload, { delivery: "guid-retry" }),
    env,
    () => Response.json({ id: "m-after-fix" }),
  );
  assert.equal(retried.status, 200);
  assert.equal(retried.body.status, "sent");
  assert.equal(retried.calls.length, 1);

  const postedRow = raw
    .prepare("SELECT state, message_id FROM posts WHERE entry_key = ?")
    .get("release:214312345") as { state: string; message_id: string };
  assert.deepEqual({ ...postedRow }, { state: "posted", message_id: "m-after-fix" });
  const cleared = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = ?")
    .get("signal-drift") as { degraded_reason: string | null };
  assert.equal(cleared.degraded_reason, null);
});

test("a 403 from Discord marks the project degraded with one log line and no retry", async () => {
  const { db, raw } = seededDb();
  const failed = await run(signedRequest("release", releasePayload()), envFor(db), () =>
    Response.json({ code: 50001, message: "Missing Access" }, { status: 403 }),
  );

  assert.equal(failed.status, 500);
  assert.equal(failed.calls.length, 1);
  assert.deepEqual(failureEvents(failed.events), ["project.degraded"]);
  assert.equal(
    failed.logs.find((log) => log.event === "project.degraded")?.reason,
    "403 missing access",
  );

  const degraded = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = 'signal-drift'")
    .get() as { degraded_reason: string | null };
  assert.equal(degraded.degraded_reason, "403 missing access");
  const post = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = 'release:214312345'")
    .get() as { state: string; error: string };
  assert.equal(post.state, "failed");
  assert.match(post.error, /403/);
});

test("a 400 logs embed.invalid with the violating field and does not retry", async () => {
  const { db, raw } = seededDb();
  const failed = await run(signedRequest("release", releasePayload()), envFor(db), () =>
    Response.json(
      {
        code: 50035,
        message: "Invalid Form Body",
        errors: {
          embeds: { "0": { title: { _errors: [{ message: "Must be 256 or fewer" }] } } },
        },
      },
      { status: 400 },
    ),
  );

  assert.equal(failed.status, 500);
  assert.equal(failed.calls.length, 1);
  assert.deepEqual(failureEvents(failed.events), ["embed.invalid"]);
  const log = failed.logs.find((entry) => entry.event === "embed.invalid")!;
  assert.equal(log.field, "embeds.0.title");
  assert.equal(log.status, 400);

  const post = raw
    .prepare("SELECT state FROM posts WHERE entry_key = 'release:214312345'")
    .get() as { state: string };
  assert.equal(post.state, "failed");
});

test("a 401 logs discord.unauthorized once and stops", async () => {
  const { db, raw } = seededDb();
  const failed = await run(signedRequest("release", releasePayload()), envFor(db), () =>
    Response.json({ code: 0, message: "401: Unauthorized" }, { status: 401 }),
  );

  assert.equal(failed.status, 500);
  assert.equal(failed.calls.length, 1);
  assert.deepEqual(failureEvents(failed.events), ["discord.unauthorized"]);

  const post = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = 'release:214312345'")
    .get() as { state: string; error: string };
  assert.equal(post.state, "failed");
  assert.match(post.error, /401/);
});

test("a 429 is retried once and then posts", async () => {
  const { db, raw } = seededDb();
  let count = 0;
  const result = await run(signedRequest("release", releasePayload()), envFor(db), () => {
    count += 1;
    return count === 1
      ? Response.json({ message: "You are being rate limited.", retry_after: 0 }, { status: 429 })
      : Response.json({ id: "m-after-429" });
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "sent");
  assert.equal(result.calls.length, 2);
  assert.ok(result.events.includes("discord.rate_limited"));
  assert.ok(result.events.includes("post.sent"));

  const post = raw
    .prepare("SELECT state, message_id FROM posts WHERE entry_key = 'release:214312345'")
    .get() as { state: string; message_id: string };
  assert.deepEqual({ ...post }, { state: "posted", message_id: "m-after-429" });
});

test("a second 429 fails after one retry, with no retry loop", async () => {
  const { db, raw } = seededDb();
  const failed = await run(signedRequest("release", releasePayload()), envFor(db), () =>
    Response.json({ message: "You are being rate limited.", retry_after: 0 }, { status: 429 }),
  );

  assert.equal(failed.status, 500);
  assert.equal(failed.calls.length, 2);
  assert.deepEqual(failureEvents(failed.events), [
    "discord.rate_limited",
    "discord.rate_limited",
    "post.failed",
  ]);

  const post = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = 'release:214312345'")
    .get() as { state: string; error: string };
  assert.equal(post.state, "failed");
  assert.match(post.error, /429/);
});

test("GET on the webhook route is 405", async () => {
  const { db } = seededDb();
  const response = await worker.fetch(
    new Request("https://worker.example/webhooks/github", { method: "GET" }),
    envFor(db),
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});
