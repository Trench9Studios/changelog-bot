/**
 * Step 4: D1 claim/commit for posts, run against real SQLite (schema/db.sql).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { makeTestDb } from "./d1-helper.ts";
import {
  claimPost,
  findProjectByRepo,
  markFailed,
  markPosted,
  recordDelivery,
} from "../src/store.ts";
import type { PostKey } from "../src/store.ts";

function seedProject(raw: ReturnType<typeof makeTestDb>["raw"], channelId = "1180000000000000001") {
  raw
    .prepare(
      `INSERT INTO projects (id, display_name, repo, source, channel_id, color, icon_url, ping_role_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "signal-drift",
      "Signal Drift",
      "trench9studios/signal-drift",
      "github_releases",
      channelId,
      3381759,
      "https://example.com/icon.png",
      "1180000000000000002",
    );
}

const post: PostKey = {
  projectId: "signal-drift",
  entryKey: "release:214312345",
  version: "0.9.4",
  title: "New lighting pass",
  entryUrl: "https://github.com/trench9studios/signal-drift/releases/tag/v0.9.4",
  channelId: "1180000000000000001",
};

test("findProjectByRepo maps the row and returns null for an unknown repo", async () => {
  const { db, raw } = makeTestDb();
  seedProject(raw);

  const project = await findProjectByRepo(db, "trench9studios/signal-drift");
  assert.deepEqual(project, {
    id: "signal-drift",
    displayName: "Signal Drift",
    channelId: "1180000000000000001",
    color: 3381759,
    iconUrl: "https://example.com/icon.png",
    pingRoleId: "1180000000000000002",
    repo: "trench9studios/signal-drift",
    source: "github_releases",
  });
  assert.equal(await findProjectByRepo(db, "someone/else"), null);
});

test("recordDelivery notes a repeated GUID without stopping anything", async () => {
  const { db } = makeTestDb();
  const first = await recordDelivery(db, "guid-1", "release", "published");
  const second = await recordDelivery(db, "guid-1", "release", "published");
  assert.deepEqual(first, { duplicate: false });
  assert.deepEqual(second, { duplicate: true });
});

test("claim, busy, failed takeover, posted dedupe and stale takeover", async () => {
  const { db, raw } = makeTestDb();
  seedProject(raw);

  // New entry: claimed.
  assert.deepEqual(await claimPost(db, post), { outcome: "claimed" });

  // Another invocation while the claim is fresh: busy.
  assert.deepEqual(await claimPost(db, post), { outcome: "busy" });

  // A previous attempt that died over 5 minutes ago: taken over.
  raw.prepare("UPDATE posts SET claimed_at = datetime('now', '-10 minutes') WHERE entry_key = ?").run(post.entryKey);
  assert.deepEqual(await claimPost(db, post), { outcome: "claimed" });
  assert.deepEqual(await claimPost(db, post), { outcome: "busy" }); // now fresh again

  // A failed attempt: taken over, and the degraded reason is recorded.
  await markFailed(db, {
    projectId: post.projectId,
    entryKey: post.entryKey,
    error: "404 10003 Unknown Channel",
    degradedReason: "404 unknown channel",
  });
  const failedRow = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = ?")
    .get(post.entryKey) as { state: string; error: string };
  assert.equal(failedRow.state, "failed");
  assert.match(failedRow.error, /404/);
  const degraded = raw
    .prepare("SELECT degraded_reason, last_error_at FROM projects WHERE id = ?")
    .get(post.projectId) as { degraded_reason: string; last_error_at: string | null };
  assert.equal(degraded.degraded_reason, "404 unknown channel");
  assert.ok(degraded.last_error_at);

  assert.deepEqual(await claimPost(db, post), { outcome: "claimed" });

  // Posted: a later claim sees the message id and stops.
  await markPosted(db, { projectId: post.projectId, entryKey: post.entryKey, messageId: "m-999" });
  assert.deepEqual(await claimPost(db, post), { outcome: "posted", messageId: "m-999" });

  const postedRow = raw
    .prepare("SELECT state, message_id, posted_at, error FROM posts WHERE entry_key = ?")
    .get(post.entryKey) as { state: string; message_id: string; posted_at: string | null; error: string | null };
  assert.equal(postedRow.state, "posted");
  assert.equal(postedRow.message_id, "m-999");
  assert.ok(postedRow.posted_at);
  assert.equal(postedRow.error, null);

  const project = raw
    .prepare("SELECT last_post_at, degraded_reason FROM projects WHERE id = ?")
    .get(post.projectId) as { last_post_at: string | null; degraded_reason: string | null };
  assert.ok(project.last_post_at);
  assert.equal(project.degraded_reason, null); // cleared on success
});

test("the unique key is per project and entry, so a new entry can claim", async () => {
  const { db, raw } = makeTestDb();
  seedProject(raw);
  assert.deepEqual(await claimPost(db, post), { outcome: "claimed" });
  assert.deepEqual(
    await claimPost(db, { ...post, entryKey: "release:214312346", version: "0.9.5" }),
    { outcome: "claimed" },
  );
});
