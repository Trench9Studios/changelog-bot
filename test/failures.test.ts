/**
 * Step 6: one failure, one log line, and the D1 fields the plan's failure
 * matrix asks for (section 6).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { degradedReasonFor, failureErrorText, logSendFailure } from "../src/failures.ts";
import type { DiscordFailure } from "../src/discord/rest.ts";

const realLog = console.log;
const realError = console.error;

function capture(fn: () => void): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = [];
  const write = (...args: unknown[]) => {
    for (const arg of args) lines.push(JSON.parse(String(arg)) as Record<string, unknown>);
  };
  console.log = write;
  console.error = write;
  try {
    fn();
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  return lines;
}

const context = {
  projectId: "signal-drift",
  channelId: "1180000000000000001",
  entryKey: "release:214312345",
};

test("404 and 403 map to the plan's degraded reasons with one log line each", () => {
  const notFound: DiscordFailure = {
    ok: false,
    kind: "not_found",
    status: 404,
    code: 10003,
    message: "Unknown Channel",
  };
  const forbidden: DiscordFailure = {
    ok: false,
    kind: "forbidden",
    status: 403,
    code: 50001,
    message: "Missing Access",
  };

  assert.equal(degradedReasonFor(notFound), "404 unknown channel");
  assert.equal(degradedReasonFor(forbidden), "403 missing access");
  assert.equal(degradedReasonFor({ ...forbidden, kind: "server", status: 500 }), null);

  const notFoundLines = capture(() => logSendFailure(context, notFound));
  assert.equal(notFoundLines.length, 1);
  assert.equal(notFoundLines[0].event, "project.degraded");
  assert.equal(notFoundLines[0].reason, "404 unknown channel");
  assert.equal(notFoundLines[0].entry_key, "release:214312345");
  assert.equal(notFoundLines[0].status, 404);

  const forbiddenLines = capture(() => logSendFailure(context, forbidden));
  assert.equal(forbiddenLines.length, 1);
  assert.equal(forbiddenLines[0].event, "project.degraded");
  assert.equal(forbiddenLines[0].reason, "403 missing access");
});

test("400 logs embed.invalid with the violating field", () => {
  const bad: DiscordFailure = {
    ok: false,
    kind: "invalid",
    status: 400,
    code: 50035,
    message: "Invalid Form Body",
    field: "embeds.0.fields.0.value",
  };
  const lines = capture(() => logSendFailure(context, bad));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, "embed.invalid");
  assert.equal(lines[0].field, "embeds.0.fields.0.value");
  assert.equal(lines[0].status, 400);
});

test("401 logs nothing here: the REST client already logged discord.unauthorized", () => {
  const unauthorized: DiscordFailure = {
    ok: false,
    kind: "unauthorized",
    status: 401,
    message: "401: Unauthorized",
  };
  assert.deepEqual(capture(() => logSendFailure(context, unauthorized)), []);
});

test("rate limits, server errors and network errors log post.failed with the error text", () => {
  const failures: DiscordFailure[] = [
    { ok: false, kind: "rate_limited", status: 429, message: "rate limited", retryAfterMs: 500 },
    { ok: false, kind: "server", status: 503, message: "unavailable" },
    { ok: false, kind: "network", status: null, message: "network down" },
  ];

  for (const failure of failures) {
    const lines = capture(() => logSendFailure(context, failure));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event, "post.failed");
    assert.equal(lines[0].kind, failure.kind);
    assert.equal(lines[0].error, failureErrorText(failure));
  }

  assert.equal(failureErrorText(failures[0]), "429 rate limited");
  assert.equal(failureErrorText(failures[2]), "network down");
});

test("a failure with no entry key (link sample) omits entry_key", () => {
  const notFound: DiscordFailure = {
    ok: false,
    kind: "not_found",
    status: 404,
    message: "Unknown Channel",
  };
  const lines = capture(() =>
    logSendFailure({ projectId: "studio-tools", channelId: "123", entryKey: null }, notFound),
  );
  assert.equal(lines.length, 1);
  assert.equal("entry_key" in lines[0], false);
});
