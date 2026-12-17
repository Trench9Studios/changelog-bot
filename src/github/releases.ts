/**
 * GitHub Releases API reader for the scheduled catch-up check.
 *
 * The linked repositories are private, so `GITHUB_TOKEN` must have read access
 * to repository contents (fine-grained: Contents read-only). The token goes
 * only in the Authorization header to api.github.com and is never logged.
 */
import type { ReleasePayload } from "../entry.ts";

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_USER_AGENT = "Trench9-Changelog-Bot (https://trench9.studio)";

export interface ListReleasesOptions {
  token: string;
}

export type ListReleasesResult =
  | { ok: true; releases: ReleasePayload[] }
  | { ok: false; status: number | null; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads the newest 100 releases for one `owner/name` repository, newest first. */
export async function listReleases(
  repo: string,
  options: ListReleasesOptions,
): Promise<ListReleasesResult> {
  const parts = repo.split("/");
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    return { ok: false, status: null, message: `Invalid repo: ${repo}` };
  }

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/releases?per_page=100`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${options.token}`,
        "user-agent": GITHUB_USER_AGENT,
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch (error) {
    return { ok: false, status: null, message: errorMessage(error) };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // handled below
  }

  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "message" in body
        ? String((body as { message: unknown }).message)
        : `HTTP ${response.status}`;
    return { ok: false, status: response.status, message };
  }
  if (!Array.isArray(body)) {
    return {
      ok: false,
      status: response.status,
      message: "GitHub releases response was not a list",
    };
  }
  return { ok: true, releases: body as ReleasePayload[] };
}
