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

/** A project row plus the bookkeeping fields commands read but the renderer does not. */
export interface StoredProject extends Project {
  degradedReason: string | null;
  lastPostAt: string | null;
  repoLinkedAt: string | null;
}

interface StoredProjectRow extends ProjectRow {
  degraded_reason: string | null;
  last_post_at: string | null;
  repo_linked_at: string | null;
}

const PROJECT_COLUMNS =
  "id, display_name, repo, source, channel_id, color, icon_url, ping_role_id, degraded_reason, last_post_at, repo_linked_at";

function rowToStoredProject(row: StoredProjectRow): StoredProject {
  return {
    ...rowToProject(row),
    degradedReason: row.degraded_reason,
    lastPostAt: row.last_post_at,
    repoLinkedAt: row.repo_linked_at,
  };
}

/** One project by slug, with its degraded reason, for commands. */
export async function getProject(db: D1Database, id: string): Promise<StoredProject | null> {
  const row = await db
    .prepare(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`)
    .bind(id)
    .first<StoredProjectRow>();
  return row ? rowToStoredProject(row) : null;
}

/** Every project, sorted by display name, for autocomplete and /changelog list. */
export async function listProjects(db: D1Database): Promise<StoredProject[]> {
  const result = await db
    .prepare(`SELECT ${PROJECT_COLUMNS} FROM projects ORDER BY display_name, id`)
    .all<StoredProjectRow>();
  return (result.results ?? []).map(rowToStoredProject);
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

export interface LinkProjectInput {
  id: string;
  displayName: string;
  repo: string | null;
  source: "github_releases" | "manual";
  channelId: string;
  color: number;
  iconUrl: string | null;
  pingRoleId?: string | null;
}

/** Creates or updates a project -> channel mapping; clears any degraded reason. */
export async function linkProject(db: D1Database, input: LinkProjectInput): Promise<void> {
  await db
    .prepare(
      `INSERT INTO projects
         (id, display_name, repo, repo_linked_at, source, channel_id, color, icon_url, ping_role_id, degraded_reason)
       VALUES (?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         display_name = excluded.display_name,
         repo_linked_at = CASE
           WHEN projects.repo IS excluded.repo THEN projects.repo_linked_at
           WHEN excluded.repo IS NULL THEN NULL
           ELSE datetime('now')
         END,
         repo = excluded.repo,
         source = excluded.source,
         channel_id = excluded.channel_id,
         color = excluded.color,
         icon_url = excluded.icon_url,
         degraded_reason = NULL`,
    )
    .bind(
      input.id,
      input.displayName,
      input.repo,
      input.repo,
      input.source,
      input.channelId,
      input.color,
      input.iconUrl,
      input.pingRoleId ?? null,
    )
    .run();
}

/** Current claim state for one entry, used by catch-up to park permanent failures. */
export async function getPostState(
  db: D1Database,
  projectId: string,
  entryKey: string,
): Promise<{ state: "claimed" | "posted" | "failed"; error: string | null } | null> {
  const row = await db
    .prepare("SELECT state, error FROM posts WHERE project_id = ? AND entry_key = ?")
    .bind(projectId, entryKey)
    .first<{ state: "claimed" | "posted" | "failed"; error: string | null }>();
  return row ?? null;
}

/** Sets or clears the role pinged on major entries. */
export async function setPingRole(
  db: D1Database,
  projectId: string,
  roleId: string | null,
): Promise<void> {
  await db
    .prepare("UPDATE projects SET ping_role_id = ? WHERE id = ?")
    .bind(roleId, projectId)
    .run();
}

/** Sets or clears the project's degraded reason. */
export async function setDegradedReason(
  db: D1Database,
  projectId: string,
  reason: string | null,
): Promise<void> {
  if (reason === null) {
    await db
      .prepare("UPDATE projects SET degraded_reason = NULL WHERE id = ?")
      .bind(projectId)
      .run();
    return;
  }
  await db
    .prepare(
      "UPDATE projects SET degraded_reason = ?, last_error_at = datetime('now') WHERE id = ?",
    )
    .bind(reason, projectId)
    .run();
}

export interface RecentPost {
  projectId: string;
  projectName: string;
  version: string;
  title: string;
  entryKey: string;
  channelId: string;
  messageId: string | null;
  postedAt: string | null;
}

interface RecentPostRow {
  project_id: string;
  project_name: string;
  version: string;
  title: string;
  entry_key: string;
  channel_id: string;
  message_id: string | null;
  posted_at: string | null;
}

function rowToRecentPost(row: RecentPostRow): RecentPost {
  return {
    projectId: row.project_id,
    projectName: row.project_name,
    version: row.version,
    title: row.title,
    entryKey: row.entry_key,
    channelId: row.channel_id,
    messageId: row.message_id,
    postedAt: row.posted_at,
  };
}

const RECENT_POST_SELECT = `SELECT p.project_id, pr.display_name AS project_name, p.version, p.title,
         p.entry_key, p.channel_id, p.message_id, p.posted_at
    FROM posts p JOIN projects pr ON pr.id = p.project_id`;

/** Last N live posts, newest first, optionally limited to one project. */
export async function listRecentPosts(
  db: D1Database,
  options: { projectId?: string | null; count: number },
): Promise<RecentPost[]> {
  const result = options.projectId
    ? await db
        .prepare(
          `${RECENT_POST_SELECT}
          WHERE p.state = 'posted' AND p.project_id = ?
          ORDER BY p.posted_at DESC, p.id DESC
          LIMIT ?`,
        )
        .bind(options.projectId, options.count)
        .all<RecentPostRow>()
    : await db
        .prepare(
          `${RECENT_POST_SELECT}
          WHERE p.state = 'posted'
          ORDER BY p.posted_at DESC, p.id DESC
          LIMIT ?`,
        )
        .bind(options.count)
        .all<RecentPostRow>();
  return (result.results ?? []).map(rowToRecentPost);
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
