/**
 * Entry + project -> the exact Discord message payload for one changelog post.
 *
 * One entry is one message with exactly one embed. The shape is pinned by
 * examples/embed-payload.json, and the caps and truncation ladder are section 3
 * of the plan ("Rules for the limits"):
 *
 *   1. Bullets longer than 200 characters are cut at a word boundary with `…`.
 *   2. A section field longer than 1000 characters splits into `Added (1/2)`,
 *      `Added (2/2)` at bullet boundaries.
 *   3. A section that needs more than two fields keeps the first two and ends
 *      the second with `…and N more in the full notes`.
 *   4. If the whole embed still exceeds 6000 characters, sections are dropped
 *      from the bottom: removed, fixed, changed, added (in that order).
 *   5. Final assert: at 5500 characters or more, send only title, description
 *      and the first two sections (added, changed); the title link carries the
 *      rest.
 *
 * `trimmed: true` in the result means something was cut; the caller logs
 * `embed.trimmed` with it.
 */
import { LIMITS, SECTION_ORDER, truncate } from "./entry.ts";
import type { Entry, SectionName } from "./entry.ts";

/** Caps from plan section 3 ("Anatomy" and "Rules for the limits"). */
export const EMBED_LIMITS = {
  authorName: 100,
  title: 200,
  description: 280,
  fieldValue: 1000,
  footer: 100,
  url: 512,
  fieldsPerSection: 2,
  total: 6000,
  finalAssert: 5500,
  content: 30,
} as const;

const SECTION_LABELS: Record<SectionName, string> = {
  added: "Added",
  changed: "Changed",
  fixed: "Fixed",
  removed: "Removed",
};

const FOOTER_BASE = "Trench 9 Studios · changelog";
const DROP_ORDER: SectionName[] = ["removed", "fixed", "changed", "added"];
/** Sections kept by step 5: the first two in render order. */
const FINAL_TWO: SectionName[] = ["added", "changed"];

/** The project fields the renderer reads (schema/project.schema.json). */
export interface Project {
  id: string;
  displayName: string;
  channelId: string;
  /** `#RRGGBB` (as in config/projects.example.json) or the integer from D1. */
  color: string | number;
  iconUrl?: string | null;
  pingRoleId?: string | null;
  repository?: string;
  repo?: string | null;
  source?: "github_releases" | "manual";
}

export interface EmbedField {
  name: string;
  value: string;
  inline: false;
}

export interface Embed {
  author: { name: string; icon_url?: string };
  title: string;
  url?: string;
  description: string;
  color: number;
  thumbnail?: { url: string };
  fields: EmbedField[];
  footer: { text: string };
  timestamp: string;
}

export interface MessagePayload {
  allowed_mentions: { parse: string[]; roles?: string[] };
  content?: string;
  embeds: Embed[];
}

export interface RenderedMessage {
  payload: MessagePayload;
  /** Characters counted against Discord's 6000 combined embed budget. */
  chars: number;
  /** true when any text was cut or any section was dropped or split. */
  trimmed: boolean;
}

/** Characters Discord counts towards the 6000 combined budget. */
export function countEmbedChars(embed: Embed): number {
  let total =
    embed.author.name.length +
    embed.title.length +
    embed.description.length +
    embed.footer.text.length;
  for (const field of embed.fields) {
    total += field.name.length + field.value.length;
  }
  return total;
}

/** `#RRGGBB` or a 0xRRGGBB integer -> the integer colour Discord wants. */
function colorValue(color: string | number): number {
  if (typeof color === "number") {
    if (Number.isInteger(color) && color >= 0 && color <= 0xffffff) return color;
    throw new Error(`Invalid project colour: ${color}`);
  }
  const match = /^#([0-9a-fA-F]{6})$/.exec(color);
  if (!match) throw new Error(`Invalid project colour: ${color}`);
  return parseInt(match[1], 16);
}

function urlWithinCap(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  return url.length <= EMBED_LIMITS.url ? url : undefined;
}

function bulletLine(bullet: string): string {
  return `• ${bullet}`;
}

function moreLine(count: number): string {
  return `…and ${count} more in the full notes`;
}

/** Greedy pack of rendered bullet lines into chunks of at most `max` chars. */
function packLines(lines: string[], max: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    const candidate = current.length === 0 ? line : `${current.join("\n")}\n${line}`;
    if (candidate.length > max && current.length > 0) {
      chunks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

interface RenderedSection {
  section: SectionName;
  fields: EmbedField[];
  /** true when a bullet was cut or bullets were dropped. Splitting alone is not a cut. */
  trimmed: boolean;
}

/** Steps 1–3 for one section: bullet cap, split at 1000, at most two fields. */
function renderSection(name: SectionName, bullets: readonly string[]): RenderedSection | null {
  const label = SECTION_LABELS[name];
  let trimmed = false;

  const lines: string[] = [];
  for (const raw of bullets) {
    const text = raw.trim();
    if (!text) continue;
    const cut = truncate(text, LIMITS.bullet);
    if (cut.length !== text.length) trimmed = true;
    lines.push(bulletLine(cut));
  }
  if (lines.length === 0) return null;

  const chunks = packLines(lines, EMBED_LIMITS.fieldValue);

  if (chunks.length === 1) {
    return {
      section: name,
      fields: [{ name: label, value: chunks[0].join("\n"), inline: false }],
      trimmed,
    };
  }

  if (chunks.length === 2) {
    return {
      section: name,
      fields: [
        { name: `${label} (1/2)`, value: chunks[0].join("\n"), inline: false },
        { name: `${label} (2/2)`, value: chunks[1].join("\n"), inline: false },
      ],
      trimmed,
    };
  }

  // Step 3: more than two fields -> keep the first two and count the rest.
  const first = [...chunks[0]];
  const second = [...chunks[1]];
  let dropped = chunks.slice(2).reduce((count, chunk) => count + chunk.length, 0);
  let marker = moreLine(dropped);

  const secondFits = () =>
    second.length > 0 && `${second.join("\n")}\n${marker}`.length <= EMBED_LIMITS.fieldValue;

  while (second.length > 0 && !secondFits()) {
    second.pop();
    dropped += 1;
    marker = moreLine(dropped);
  }

  if (second.length > 0) {
    return {
      section: name,
      fields: [
        { name: `${label} (1/2)`, value: first.join("\n"), inline: false },
        { name: `${label} (2/2)`, value: `${second.join("\n")}\n${marker}`, inline: false },
      ],
      trimmed: true,
    };
  }

  // Degenerate case: no room for the marker in a second field. Put the first
  // field and the marker in one field instead.
  while (first.length > 0 && `${first.join("\n")}\n${marker}`.length > EMBED_LIMITS.fieldValue) {
    first.pop();
    dropped += 1;
    marker = moreLine(dropped);
  }
  const value = first.length > 0 ? `${first.join("\n")}\n${marker}` : marker;
  return {
    section: name,
    fields: [{ name: label, value, inline: false }],
    trimmed: true,
  };
}

/**
 * Turns an entry and its project into the JSON body for
 * `POST /channels/{channel_id}/messages`, with the plan's caps applied.
 */
export function buildMessage(entry: Entry, project: Project): RenderedMessage {
  const color = colorValue(project.color);

  const authorSource = project.displayName.trim();
  const authorName = truncate(authorSource, EMBED_LIMITS.authorName);
  const iconUrl = urlWithinCap(project.iconUrl);
  const author: Embed["author"] = {
    name: authorName,
    ...(iconUrl ? { icon_url: iconUrl } : {}),
  };

  // Title is `{entry.title} · v{entry.version}`; keep the version suffix when cutting.
  const suffix = ` · v${entry.version}`;
  const titleFull = `${entry.title.trim()}${suffix}`;
  const title =
    suffix.length >= EMBED_LIMITS.title
      ? truncate(titleFull, EMBED_LIMITS.title)
      : `${truncate(entry.title.trim(), EMBED_LIMITS.title - suffix.length)}${suffix}`;

  const descriptionSource = entry.summary.trim();
  const description = truncate(descriptionSource, EMBED_LIMITS.description);
  const url = urlWithinCap(entry.url);
  const thumbnailUrl = urlWithinCap(entry.thumbnail);

  const footerSource = entry.prerelease ? `${FOOTER_BASE} · pre-release` : FOOTER_BASE;
  const footerText = truncate(footerSource, EMBED_LIMITS.footer);

  let trimmed =
    authorName !== authorSource ||
    title !== titleFull ||
    description !== descriptionSource ||
    footerText !== footerSource;

  // Sections in render order, each already through steps 1–3.
  let sections: RenderedSection[] = [];
  for (const name of SECTION_ORDER) {
    const bullets = entry.sections[name];
    if (!bullets || bullets.length === 0) continue;
    const rendered = renderSection(name, bullets);
    if (!rendered) continue;
    if (rendered.trimmed) trimmed = true;
    sections.push(rendered);
  }

  const baseChars = authorName.length + title.length + description.length + footerText.length;
  const fieldsChars = (list: RenderedSection[]) =>
    list.reduce(
      (sum, section) =>
        sum +
        section.fields.reduce((inner, field) => inner + field.name.length + field.value.length, 0),
      0,
    );
  let chars = baseChars + fieldsChars(sections);

  // Step 4: over the 6000 budget -> drop sections from the bottom.
  while (chars > EMBED_LIMITS.total && sections.length > 0) {
    for (const name of DROP_ORDER) {
      const index = sections.findIndex((section) => section.section === name);
      if (index >= 0) {
        chars -= fieldsChars([sections[index]]);
        sections.splice(index, 1);
        trimmed = true;
        break;
      }
    }
  }

  // Step 5: final assert at 5500 -> only title, description and the first two sections.
  if (chars >= EMBED_LIMITS.finalAssert) {
    const kept = sections.filter((section) => FINAL_TWO.includes(section.section));
    if (kept.length !== sections.length) trimmed = true;
    sections = kept;
    chars = baseChars + fieldsChars(sections);
  }

  const fields = sections.flatMap((section) => section.fields);

  const embed: Embed = {
    author,
    title,
    ...(url ? { url } : {}),
    description,
    color,
    ...(thumbnailUrl ? { thumbnail: { url: thumbnailUrl } } : {}),
    fields,
    footer: { text: footerText },
    timestamp: entry.date,
  };

  // A role ping goes in content and is the only allowed mention.
  const pingRole = entry.major && project.pingRoleId ? project.pingRoleId : null;
  const payload: MessagePayload = {
    allowed_mentions: pingRole ? { parse: [], roles: [pingRole] } : { parse: [] },
    ...(pingRole ? { content: `<@&${pingRole}>` } : {}),
    embeds: [embed],
  };

  return { payload, chars: countEmbedChars(embed), trimmed };
}
