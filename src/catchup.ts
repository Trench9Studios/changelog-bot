/**
 * Scheduled catch-up for GitHub releases that had no webhook delivery, for
 * example when GitHub could not reach the Worker or a delivery was missed.
 *
 * Runs on the cron trigger in wrangler.toml. For each linked GitHub project:
 *   1. Read the newest releases from GitHub (up to 100 per run).
 *   2. Keep only non-draft releases published at or after the current repo was
 *      linked, so linking or relinking a repo never backfills old releases.
 *   3. Post them oldest first through the same claim/commit path as webhooks.
 *      Releases already posted are skipped; permanent 400 failures stay parked,
 *      while transient failures can be retried on the next run.
 *
 * Degraded projects are skipped so a broken channel is not hit every 15 minutes.
 */
import type { ReleasePayload } from "./entry.ts";
import { listReleases } from "./github/releases.ts";
import { logEvent } from "./log.ts";
import { postRelease } from "./posting.ts";
import type { PostingEnv } from "./posting.ts";
import { getPostState, listProjects } from "./store.ts";

export interface CatchupEnv extends PostingEnv {
  GITHUB_TOKEN?: string;
}

export interface CatchupSummary {
  projects: number;
  releases: number;
  posted: number;
  deduped: number;
  skipped: number;
  failed: number;
  errors: number;
}

/** Reads SQLite `datetime('now')` (`YYYY-MM-DD HH:MM:SS`, UTC) as epoch ms. */
function sqliteUtcMs(value: string): number | null {
  const trimmed = value.trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function releaseMs(release: ReleasePayload): number | null {
  const ms = Date.parse(release.published_at ?? release.created_at ?? "");
  return Number.isFinite(ms) ? ms : null;
}

/** 400/422 means the payload itself is bad; retrying it every 15 minutes is noise. */
function isPermanentFailure(error: string | null): boolean {
  return typeof error === "string" && /^(400|422)\b/.test(error);
}

export async function catchUpReleases(env: CatchupEnv): Promise<CatchupSummary> {
  const summary: CatchupSummary = {
    projects: 0,
    releases: 0,
    posted: 0,
    deduped: 0,
    skipped: 0,
    failed: 0,
    errors: 0,
  };

  const token = env.GITHUB_TOKEN?.trim() ?? "";
  if (!token) {
    logEvent("warn", "catchup.skipped", { reason: "missing_github_token" });
    return summary;
  }

  const projects = (await listProjects(env.DB)).filter(
    (project) => project.source === "github_releases" && project.repo && !project.degradedReason,
  );
  summary.projects = projects.length;

  for (const project of projects) {
    const repo = project.repo!;
    const cutoff = project.repoLinkedAt ? sqliteUtcMs(project.repoLinkedAt) : null;
    if (cutoff === null) {
      summary.errors += 1;
      logEvent("error", "catchup.invalid_project", {
        project: project.id,
        repository: repo,
        error: "repo_linked_at is not a timestamp",
      });
      continue;
    }

    const listed = await listReleases(repo, { token });
    if (!listed.ok) {
      summary.errors += 1;
      logEvent("error", "catchup.fetch_failed", {
        project: project.id,
        repository: repo,
        status: listed.status,
        error: listed.message,
      });
      continue;
    }

    const candidates = listed.releases
      .filter((release) => release.draft !== true)
      .map((release) => ({ release, at: releaseMs(release) }))
      .filter(
        (item): item is { release: ReleasePayload; at: number } =>
          item.at !== null && item.at >= cutoff,
      )
      .sort((a, b) => a.at - b.at || a.release.id - b.release.id)
      .map((item) => item.release);
    summary.releases += candidates.length;

    for (const release of candidates) {
      const existing = await getPostState(env.DB, project.id, `release:${release.id}`);
      if (existing?.state === "failed" && isPermanentFailure(existing.error)) {
        summary.skipped += 1;
        continue;
      }

      const result = await postRelease(env, project, release, { via: "catchup" });
      if (result.outcome === "sent") {
        summary.posted += 1;
      } else if (result.outcome === "failed") {
        summary.failed += 1;
        // One failure is enough for this run; the next run can retry the backlog.
        break;
      } else {
        summary.deduped += 1;
      }
    }
  }

  logEvent("info", "catchup.done", { ...summary });
  return summary;
}
