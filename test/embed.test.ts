/**
 * Acceptance check from the plan's build order, step 3:
 * examples/entry.json + the signal-drift project must render byte-identically
 * to examples/embed-payload.json, plus the caps and truncation ladder of §3.
 *
 * Run with `npm test` (node:test, no framework).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { buildMessage, EMBED_LIMITS } from "../src/embed.ts";
import type { Project } from "../src/embed.ts";
import type { Entry } from "../src/entry.ts";

function read(relativePath: string): string {
  return readFileSync(join(import.meta.dirname, "..", relativePath), "utf8");
}

function json<T>(relativePath: string): T {
  return JSON.parse(read(relativePath)) as T;
}

const project = json<{ projects: Project[] }>("config/projects.example.json").projects[0];
const entry = json<Entry>("examples/entry.json");

/** A bullet that survives truncation untouched: exactly 200 characters. */
function longBullet(seed: number): string {
  const head = `b${seed} `;
  return head + "x".repeat(200 - head.length);
}

function longEntry(): Entry {
  const twelve = Array.from({ length: 12 }, (_, i) => longBullet(i));
  return {
    ...entry,
    sections: { added: twelve, changed: twelve, fixed: twelve, removed: twelve },
  };
}

test("signal-drift entry renders byte-identical to examples/embed-payload.json", () => {
  const result = buildMessage(entry, project);
  const actual = `${JSON.stringify(result.payload, null, 2)}\n`;
  assert.equal(actual, read("examples/embed-payload.json"));
  assert.equal(result.chars, 736);
  assert.equal(result.trimmed, false);
});

test("caps: long author, title, description and bullet are cut at word boundaries", () => {
  const words = (word: string) => Array.from({ length: 120 }, () => word).join(" ");
  const long: Entry = {
    ...entry,
    title: words("headline"),
    summary: words("summary"),
    sections: { added: [words("bullet")] },
  };
  const { payload } = buildMessage(long, { ...project, displayName: words("studio") });
  const embed = payload.embeds[0];

  assert.ok(embed.author.name.length <= EMBED_LIMITS.authorName);
  assert.ok(embed.description.length <= EMBED_LIMITS.description);
  assert.ok(embed.author.name.endsWith("…"));
  assert.ok(embed.description.endsWith("…"));
  assert.ok(embed.title.length <= EMBED_LIMITS.title);
  assert.ok(embed.title.endsWith(" · v0.9.4"));
  const value = embed.fields[0].value;
  assert.ok(value.startsWith("• "));
  assert.ok(value.length <= 2 + 200);
  assert.ok(value.length > 150); // cut at a word boundary, not a single long token
  assert.ok(value.endsWith("…"));
});

test("trimmed is true when the author name, title or description is cut", () => {
  const words = (word: string) => Array.from({ length: 120 }, () => word).join(" ");

  const author = buildMessage(entry, { ...project, displayName: words("studio") });
  assert.equal(author.trimmed, true);
  assert.ok(author.payload.embeds[0].author.name.endsWith("…"));

  const title = buildMessage({ ...entry, title: words("headline") }, project);
  assert.equal(title.trimmed, true);
  assert.ok(title.payload.embeds[0].title.endsWith(" · v0.9.4"));
  assert.ok(title.payload.embeds[0].title.length <= EMBED_LIMITS.title);

  const description = buildMessage({ ...entry, summary: words("summary") }, project);
  assert.equal(description.trimmed, true);
  assert.ok(description.payload.embeds[0].description.endsWith("…"));
});

test("a section over 1000 characters splits into Added (1/2) and Added (2/2)", () => {
  const bullets = Array.from({ length: 8 }, (_, i) => longBullet(i));
  const { payload, trimmed } = buildMessage(
    { ...entry, sections: { added: bullets } },
    project,
  );
  const fields = payload.embeds[0].fields;
  assert.deepEqual(fields.map((f) => f.name), ["Added (1/2)", "Added (2/2)"]);
  for (const field of fields) {
    assert.ok(field.value.length <= EMBED_LIMITS.fieldValue);
    assert.equal(field.inline, false);
  }
  assert.equal(fields.flatMap((f) => f.value.split("\n")).length, 8);
  assert.equal(trimmed, false); // nothing was cut, only split
});

test("more than two fields keeps two and says how many were left out", () => {
  const bullets = Array.from({ length: 12 }, (_, i) => longBullet(i));
  const { payload, trimmed } = buildMessage(
    { ...entry, sections: { added: bullets } },
    project,
  );
  const fields = payload.embeds[0].fields;
  assert.deepEqual(fields.map((f) => f.name), ["Added (1/2)", "Added (2/2)"]);
  assert.ok(fields[1].value.endsWith("…and 4 more in the full notes"));
  for (const field of fields) {
    assert.ok(field.value.length <= EMBED_LIMITS.fieldValue);
  }
  assert.equal(trimmed, true);
});

test("a full embed stays inside 6000 characters by dropping removed first", () => {
  const result = buildMessage(longEntry(), project);
  const embed = result.payload.embeds[0];
  assert.equal(result.trimmed, true);
  assert.ok(result.chars <= EMBED_LIMITS.total);
  const names = embed.fields.map((f) => f.name);
  assert.ok(names.every((name) => !name.startsWith("Removed")));
  assert.ok(names.some((name) => name.startsWith("Added")));
  assert.ok(names.some((name) => name.startsWith("Changed")));
  assert.ok(names.some((name) => name.startsWith("Fixed")));
});

test("at 5500 characters or more only title, description and the first two sections stay", () => {
  const twelve = Array.from({ length: 12 }, (_, i) => longBullet(i));
  const partial: Entry = {
    ...longEntry(),
    sections: {
      added: twelve,
      changed: twelve,
      fixed: twelve,
      removed: [longBullet(100), longBullet(101)],
    },
  };
  const result = buildMessage(partial, project);
  const embed = result.payload.embeds[0];
  const names = embed.fields.map((f) => f.name);
  assert.equal(result.trimmed, true);
  assert.ok(names.length > 0);
  assert.equal(embed.timestamp, entry.date);
  assert.ok(names.every((name) => name.startsWith("Added") || name.startsWith("Changed")));
  assert.ok(result.chars < EMBED_LIMITS.finalAssert);
  assert.equal(embed.url, entry.url); // the link to the full notes is kept
  assert.ok(result.chars <= EMBED_LIMITS.total);
});

test("a major entry pings the role in content and allows only that role", () => {
  const major = buildMessage({ ...entry, major: true }, project).payload;
  assert.equal(major.content, `<@&${project.pingRoleId}>`);
  assert.deepEqual(major.allowed_mentions, { parse: [], roles: [project.pingRoleId!] });

  const normal = buildMessage({ ...entry, major: false }, project).payload;
  assert.equal("content" in normal, false);
  assert.deepEqual(normal.allowed_mentions, { parse: [] });

  const noRole = buildMessage({ ...entry, major: true }, { ...project, pingRoleId: null }).payload;
  assert.equal("content" in noRole, false);
  assert.deepEqual(noRole.allowed_mentions, { parse: [] });
});

test("pre-release entries get the footer suffix", () => {
  const embed = buildMessage({ ...entry, prerelease: true }, project).payload.embeds[0];
  assert.equal(embed.footer.text, "Trench 9 Studios · changelog · pre-release");
});

test("colour converts from hex, integers pass through, and missing icon/thumbnail are omitted", () => {
  const hex = buildMessage(entry, { ...project, color: "#E8A33D", iconUrl: null }).payload
    .embeds[0];
  assert.equal(hex.color, 0xe8a33d);
  assert.equal("icon_url" in hex.author, false);

  const int = buildMessage(entry, { ...project, color: 0x3399ff }).payload.embeds[0];
  assert.equal(int.color, 3381759);

  const bare = buildMessage({ ...entry, thumbnail: undefined, url: undefined }, project).payload
    .embeds[0];
  assert.equal("thumbnail" in bare, false);
  assert.equal("url" in bare, false);

  assert.throws(() => buildMessage(entry, { ...project, color: "blue" }));
});

test("empty sections are dropped and no field has an empty value", () => {
  const fields = buildMessage(
    { ...entry, sections: { added: ["kept", "   "], removed: [] } },
    project,
  ).payload.embeds[0].fields;
  assert.deepEqual(fields, [{ name: "Added", value: "• kept", inline: false }]);
});
