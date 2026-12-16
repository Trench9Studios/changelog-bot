/**
 * Release body -> changelog entry.
 *
 * One parser, two callers: the GitHub `release` webhook (body -> sections) and
 * `/changelog post` (the `notes` option uses the same heading syntax). The
 * output shape is schema/entry.schema.json; the caps below are deliberately
 * tighter than Discord's, so the renderer rarely has to truncate anything.
 */

export const SECTION_ORDER = ["added", "changed", "fixed", "removed"] as const;
export type SectionName = (typeof SECTION_ORDER)[number];

/** Caps from schema/entry.schema.json. Discord's own caps are far looser. */
export const LIMITS = {
  title: 100,
  summary: 280,
  bullet: 200,
  bulletsPerSection: 12,
} as const;

export interface Entry {
  schemaVersion: 1;
  project: string;
  version: string;
  title: string;
  summary: string;
  date: string;
  url?: string;
  thumbnail?: string;
  major: boolean;
  /** true adds " · pre-release" to the embed footer. Omitted when false. */
  prerelease?: boolean;
  sections: Partial<Record<SectionName, string[]>>;
}

/** Only the parts of GitHub's release object this file reads. */
export interface ReleaseAsset {
  name: string;
  content_type?: string | null;
  browser_download_url: string;
}

export interface ReleasePayload {
  id: number;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  html_url: string;
  published_at?: string | null;
  created_at?: string | null;
  prerelease?: boolean;
  draft?: boolean;
  assets?: ReleaseAsset[];
  repository?: { full_name?: string };
}

/** Heading text -> section. Anything else is a heading we do not guess at. */
const SECTION_ALIASES: Record<string, SectionName> = {
  added: "added",
  changed: "changed",
  fixed: "fixed",
  fix: "fixed",
  fixes: "fixed",
  removed: "removed",
};

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Cut at a word boundary and mark the cut, so nothing is silently mangled. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  const kept = space > max * 0.6 ? cut.slice(0, space) : cut;
  return `${kept.trimEnd()}…`;
}

export interface ParsedBody {
  summary: string;
  sections: Partial<Record<SectionName, string[]>>;
}

/**
 * Reads the Keep a Changelog style body described in examples/release-body.md:
 * HTML comments stripped, the paragraph above the first heading is the summary,
 * `### Added|Changed|Fixed|Removed` (case-insensitive) start a section, and each
 * `-`, `*` or `•` line is one bullet. Text under an unrecognised heading is
 * dropped rather than guessed into a section.
 */
export function parseReleaseBody(raw: string): ParsedBody {
  const body = raw.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");

  const summaryParts: string[] = [];
  const collected: Partial<Record<SectionName, string[]>> = {};
  let current: SectionName | null = null;
  let sawHeading = false;

  for (const line of body.split("\n")) {
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      sawHeading = true;
      const key = heading[1].toLowerCase().replace(/[^a-z]/g, "");
      current = SECTION_ALIASES[key] ?? null;
      continue;
    }

    const bullet = /^\s*[-*•]\s+(.+?)\s*$/.exec(line);
    if (bullet) {
      if (!current) continue; // a bullet outside a known section has no home
      const list = (collected[current] ??= []);
      if (list.length < LIMITS.bulletsPerSection) {
        list.push(truncate(collapse(bullet[1]), LIMITS.bullet));
      }
      continue;
    }

    if (!sawHeading && line.trim() !== "") {
      summaryParts.push(line.trim());
    }
  }

  // Fixed order, empty sections dropped.
  const sections: Partial<Record<SectionName, string[]>> = {};
  for (const name of SECTION_ORDER) {
    const list = collected[name];
    if (list && list.length > 0) sections[name] = list;
  }

  return {
    summary: truncate(collapse(summaryParts.join(" ")), LIMITS.summary),
    sections,
  };
}

/** `v0.9.4` and `0.9.4` both become `0.9.4`. */
export function normalizeVersion(tag: string): string {
  return tag.trim().replace(/^v(?=\d)/i, "");
}

/** A `.0.0` release is major; that is the only thing that triggers a role ping. */
function isMajor(version: string): boolean {
  return /^\d+\.0\.0$/.test(version);
}

/** First image asset attached to the release, if any, becomes the thumbnail. */
function thumbnailFromAssets(assets: ReleaseAsset[] | undefined): string | undefined {
  return assets?.find((asset) => (asset.content_type ?? "").startsWith("image/"))
    ?.browser_download_url;
}

/**
 * Builds the entry the renderer expects from a webhook release payload.
 * `projectId` is the slug of the project row the repository was matched to.
 */
export function entryFromRelease(release: ReleasePayload, projectId: string): Entry {
  const version = normalizeVersion(release.tag_name);
  const parsed = parseReleaseBody(release.body ?? "");
  const title = truncate(collapse(release.name ?? "") || `Version ${version}`, LIMITS.title);
  const publishedAt = release.published_at ?? release.created_at ?? null;

  const entry: Entry = {
    schemaVersion: 1,
    project: projectId,
    version,
    title,
    summary: parsed.summary || title,
    date: new Date(publishedAt ?? Date.now()).toISOString(),
    url: release.html_url,
    major: isMajor(version) && release.prerelease !== true,
    sections: parsed.sections,
  };

  const thumbnail = thumbnailFromAssets(release.assets);
  if (thumbnail) entry.thumbnail = thumbnail;
  if (release.prerelease === true) entry.prerelease = true;

  return entry;
}
