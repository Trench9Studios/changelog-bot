/**
 * D1 access: project lookup, delivery record and the claim/commit protocol for
 * posts (plan section 5, "The posting sequence").
 *
 * Two guards and not one: the delivery GUID tells us this exact HTTP request
 * was seen before, but it must NOT mean "handled" — a failed post is retried
 * by GitHub with the same GUID. The `posts` row, unique on
 * `(project_id, entry_key)`, is what says whether an entry is live.
 */
import type { Project } from "./embed.ts";

interface ProjectRow {
  id: string;
  display_name: string;
  repo: string | null;
  source: "github_releases" | "manual";
  channel_id: string;
  color: number;
  icon_url: string | null;
  ping_role_id: string | null;
}

function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    displayName: row.display_name,
    channelId: row.channel_id,
    color: row.color,
    iconUrl: row.icon_url,
    pingRoleId: row.ping_role_id,
    repo: row.repo,
    source: row.source,
  };
}

/** Finds the project mapped to `owner/name`, or null if the repo is unmapped. */
export async function findProjectByRepo(
  db: D1Database,
  repo: string,
): Promise<Project | null> {
  const row = await db
    .prepare(
      `SELECT id, display_name, repo, source, channel_id, color, icon_url, ping_role_id
         FROM projects
        WHERE repo = ?`,
    )
    .bind(repo)
    .first<ProjectRow>();
  return row ? rowToProject(row) : null;
}

/**
 * Records the delivery GUID. The result only tells the caller whether this
 * GUID was seen before; it never stops the post on its own.
 */
export async function recordDelivery(
  db: D1Database,
  deliveryId: string,
  event: string,
  action: string | null,
): Promise<{ duplicate: boolean }> {
  const result = await db
    .prepare("INSERT OR IGNORE INTO deliveries (delivery_id, event, action) VALUES (?, ?, ?)")
    .bind(deliveryId, event, action)
    .run();
  return { duplicate: (result.meta?.changes ?? 0) === 0 };
}

export interface PostKey {
  projectId: string;
  entryKey: string;
  version: string;
  title: string;
  entryUrl: string | null;
  channelId: string;
}

export type ClaimOutcome =
  | { outcome: "claimed" }
  | { outcome: "posted"; messageId: string | null }
  | { outcome: "busy" };

/** A `claimed` row older than this is treated as a dead attempt and taken over. */
const STALE_CLAIM_SQL = "datetime('now', '-5 minutes')";

/**
 * Claims the right to post one entry.
 *
 *   new row                  -> claimed
 *   state = posted            -> posted (200, log post.deduped)
 *   state = failed            -> taken over and claimed
 *   state = claimed, stale    -> taken over and claimed
 *   state = claimed, fresh    -> busy (another invocation is working on it)
 */
export async function claimPost(db: D1Database, post: PostKey): Promise<ClaimOutcome> {
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO posts
         (project_id, entry_key, version, title, entry_url, channel_id, state)
       VALUES (?, ?, ?, ?, ?, ?, 'claimed')`,
    )
    .bind(
      post.projectId,
      post.entryKey,
      post.version,
      post.title,
      post.entryUrl,
      post.channelId,
    )
    .run();
  if ((inserted.meta?.changes ?? 0) === 1) return { outcome: "claimed" };

  const existing = await db
    .prepare("SELECT state, message_id FROM posts WHERE project_id = ? AND entry_key = ?")
    .bind(post.projectId, post.entryKey)
    .first<{ state: string; message_id: string | null }>();
  if (!existing) return { outcome: "busy" };
  if (existing.state === "posted") {
    return { outcome: "posted", messageId: existing.message_id };
  }

  if (existing.state === "failed") {
    const taken = await db
      .prepare(
        `UPDATE posts
            SET state = 'claimed', error = NULL, claimed_at = datetime('now')
          WHERE project_id = ? AND entry_key = ? AND state = 'failed'`,
      )
      .bind(post.projectId, post.entryKey)
      .run();
    return (taken.meta?.changes ?? 0) === 1 ? { outcome: "claimed" } : { outcome: "busy" };
  }

  // state = 'claimed': take over only when the previous claim is stale.
  const stale = await db
    .prepare(
      `UPDATE posts
          SET claimed_at = datetime('now')
        WHERE project_id = ? AND entry_key = ?
          AND state = 'claimed' AND claimed_at <= ${STALE_CLAIM_SQL}`,
    )
    .bind(post.projectId, post.entryKey)
    .run();
  return (stale.meta?.changes ?? 0) === 1 ? { outcome: "claimed" } : { outcome: "busy" };
}

/** Marks the entry as live and records when the project last posted. */
export async function markPosted(
  db: D1Database,
  input: { projectId: string; entryKey: string; messageId: string },
): Promise<void> {
  await db
    .prepare(
      `UPDATE posts
          SET state = 'posted', message_id = ?, error = NULL, posted_at = datetime('now')
        WHERE project_id = ? AND entry_key = ?`,
    )
    .bind(input.messageId, input.projectId, input.entryKey)
    .run();
  await db
    .prepare(
      `UPDATE projects
          SET last_post_at = datetime('now'), degraded_reason = NULL
        WHERE id = ?`,
    )
    .bind(input.projectId)
    .run();
}

/** Marks the attempt failed so a later retry can claim the entry again. */
export async function markFailed(
  db: D1Database,
  input: {
    projectId: string;
    entryKey: string;
    error: string;
    degradedReason?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE posts SET state = 'failed', error = ?
        WHERE project_id = ? AND entry_key = ?`,
    )
    .bind(input.error, input.projectId, input.entryKey)
    .run();
  if (input.degradedReason) {
    await db
      .prepare(
        `UPDATE projects
            SET degraded_reason = ?, last_error_at = datetime('now')
          WHERE id = ?`,
      )
      .bind(input.degradedReason, input.projectId)
      .run();
  }
}
