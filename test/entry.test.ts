/**
 * The acceptance check from the plan's build order, step 2:
 * examples/release-body.md must parse to examples/entry.json, exactly.
 *
 * Run with `npm test` (node:test, no framework).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { entryFromRelease, parseReleaseBody } from "../src/entry.ts";

/** Reads a file from examples/, relative to this file, so `npm test` works from anywhere. */
function example(name: string): string {
  return readFileSync(join(import.meta.dirname, "..", "examples", name), "utf8");
}

function releaseFixture(): Record<string, unknown> {
  const release = JSON.parse(example("release.json")) as Record<string, unknown>;
  release.body = example("release-body.md");
  return release;
}

test("release body parses to the committed entry", () => {
  const expected = JSON.parse(example("entry.json"));
  // deno-lint-ignore no-explicit-any
  const actual = entryFromRelease(releaseFixture() as never, "signal-drift");
  assert.deepEqual(actual, expected);
});

test("html comments are stripped and every section is kept in order", () => {
  const { summary, sections } = parseReleaseBody(example("release-body.md"));
  assert.equal(
    summary,
    "The lighting pass is in, and a crash on quit no longer corrupts the save. Photo mode is behind a new key.",
  );
  assert.deepEqual(Object.keys(sections), ["added", "changed", "fixed", "removed"]);
  assert.equal(sections.added?.length, 2);
  assert.equal(sections.fixed?.length, 3);
  assert.ok(!summary.includes("How to write a GitHub release body"));
});

test("unknown headings are dropped, not guessed", () => {
  const { summary, sections } = parseReleaseBody(
    ["Summary line.", "", "### Added", "- kept", "", "### Notes", "- dropped", "", "### Fixed", "- also kept"].join("\n"),
  );
  assert.equal(summary, "Summary line.");
  assert.deepEqual(sections, { added: ["kept"], fixed: ["also kept"] });
});

test("bullets outside a section and long bullets are handled", () => {
  const long = "x".repeat(400);
  const { summary, sections } = parseReleaseBody(["- orphan", "", "Summary.", "", "### Added", `- ${long}`].join("\n"));
  assert.equal(summary, "Summary."); // an orphan bullet never becomes the summary
  const bullet = sections.added?.[0] ?? "";
  assert.equal(bullet.length, 200);
  assert.ok(bullet.endsWith("…"));
});

test("a section stops at twelve bullets", () => {
  const body = ["Summary.", "", "### Added", ...Array.from({ length: 20 }, (_, i) => `- b${i}`)].join("\n");
  assert.equal(parseReleaseBody(body).sections.added?.length, 12);
});

test("a `.0.0` version is major, a pre-release never is", () => {
  const base = { ...releaseFixture(), body: "Notes." } as Record<string, unknown>;
  const major = entryFromRelease({ ...base, tag_name: "v1.0.0" } as never, "signal-drift");
  assert.equal(major.major, true);
  assert.equal(major.version, "1.0.0");
  const pre = entryFromRelease({ ...base, tag_name: "v1.0.0", prerelease: true } as never, "signal-drift");
  assert.equal(pre.major, false);
});

test("no image asset means no thumbnail, and a missing name falls back to the version", () => {
  const release = { ...releaseFixture(), assets: [], name: null } as Record<string, unknown>;
  const entry = entryFromRelease(release as never, "signal-drift");
  assert.equal(entry.thumbnail, undefined);
  assert.equal(entry.title, "Version 0.9.4");
  assert.equal(entry.date, "2026-12-06T18:30:00.000Z");
});
