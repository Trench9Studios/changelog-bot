/**
 * Step 4: Discord REST posting rules — auth header, 429 retry once, 5xx and
 * network backoff, and no retry on 400/401/403/404 (plan section 6).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { editOriginalResponse, MAX_ATTEMPTS, postMessage, RETRY_DELAYS_MS } from "../src/discord/rest.ts";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) throw next;
    return next.clone();
  }) as typeof fetch;
  return { impl, calls };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function setup(responses: Array<Response | Error>) {
  const { impl, calls } = fakeFetch(responses);
  const sleeps: number[] = [];
  const options = {
    token: "test-token",
    fetch: impl,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      return;
    },
    random: () => 0.5, // no jitter: delay equals the base value
  };
  return { options, calls, sleeps };
}

test("a successful post sends the bot token and the payload to the channel route", async () => {
  const { options, calls, sleeps } = setup([jsonResponse(200, { id: "1180000000000000999" })]);
  const payload = { allowed_mentions: { parse: [] }, embeds: [{ title: "x" }] };

  const result = await postMessage("1180000000000000001", payload, options);

  assert.deepEqual(result, { ok: true, messageId: "1180000000000000999" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://discord.com/api/v10/channels/1180000000000000001/messages");
  assert.equal(calls[0].init.method, "POST");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bot test-token");
  assert.equal(headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), payload);
  assert.deepEqual(sleeps, []);
});

test("a 429 waits retry_after and retries once", async () => {
  const { options, calls, sleeps } = setup([
    jsonResponse(429, { message: "You are being rate limited.", retry_after: 0.5, global: false }),
    jsonResponse(200, { id: "m1" }),
  ]);

  const result = await postMessage("123", { embeds: [] }, options);
  assert.deepEqual(result, { ok: true, messageId: "m1" });
  assert.deepEqual(sleeps, [500]);
  assert.equal(calls.length, 2);
});

test("a second 429 fails without another retry", async () => {
  const { options, calls, sleeps } = setup([
    jsonResponse(429, { message: "rate limited", retry_after: 1.25 }, {
      "x-ratelimit-reset-after": "1.25",
    }),
  ]);

  const result = await postMessage("123", { embeds: [] }, options);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "rate_limited");
    assert.equal(result.retryAfterMs, 1250);
  }
  assert.deepEqual(sleeps, [1250]);
  assert.equal(calls.length, 2);
});

test("5xx retries with 250 ms then 1 s backoff and can recover within three attempts", async () => {
  const { options, calls, sleeps } = setup([
    jsonResponse(503, { message: "unavailable" }),
    jsonResponse(502, { message: "bad gateway" }),
    jsonResponse(200, { id: "m2" }),
  ]);

  const result = await postMessage("123", { embeds: [] }, options);
  assert.deepEqual(result, { ok: true, messageId: "m2" });
  assert.equal(MAX_ATTEMPTS, 3);
  assert.deepEqual(sleeps, [RETRY_DELAYS_MS[0], RETRY_DELAYS_MS[1]]);
  assert.equal(calls.length, 3);
});

test("5xx gives up after three attempts in total", async () => {
  const { options, calls, sleeps } = setup([jsonResponse(500, { message: "server error" })]);

  const result = await postMessage("123", { embeds: [] }, options);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "server");
  assert.deepEqual(sleeps, [250, 1000]);
  assert.equal(calls.length, 3); // first try + two retries
});

test("a network error follows the same backoff and ends as network", async () => {
  const { options, calls, sleeps } = setup([new TypeError("network down")]);

  const result = await postMessage("123", { embeds: [] }, options);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "network");
    assert.equal(result.status, null);
    assert.match(result.message, /network down/);
  }
  assert.deepEqual(sleeps, [250, 1000]);
  assert.equal(calls.length, 3);
});

test("a 400 names the invalid field and is not retried", async () => {
  const { options, calls, sleeps } = setup([
    jsonResponse(400, {
      code: 50035,
      message: "Invalid Form Body",
      errors: {
        embeds: {
          "0": {
            fields: {
              "0": { value: { _errors: [{ code: "BASE_TYPE_MAX_LENGTH", message: "too long" }] } },
            },
          },
        },
      },
    }),
  ]);

  const result = await postMessage("123", { embeds: [] }, options);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "invalid");
    assert.equal(result.status, 400);
    assert.equal(result.field, "embeds.0.fields.0.value");
    assert.equal(result.code, 50035);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("editOriginalResponse PATCHes the interaction webhook without a bot token", async () => {
  const { impl, calls } = fakeFetch([jsonResponse(200, { id: "orig-1" })]);
  const result = await editOriginalResponse("app-1", "interaction-token", { content: "Done." }, { fetch: impl });

  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://discord.com/api/v10/webhooks/app-1/interaction-token/messages/@original");
  assert.equal(calls[0].init.method, "PATCH");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal("authorization" in headers, false);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { content: "Done." });
});

test("401, 403 and 404 are never retried", async () => {
  const cases: Array<[number, string, number | undefined]> = [
    [401, "unauthorized", 0],
    [403, "forbidden", 50001],
    [404, "not_found", 10003],
  ];
  for (const [status, kind, code] of cases) {
    const { options, calls, sleeps } = setup([
      jsonResponse(status, { code, message: `status ${status}` }),
    ]);
    const result = await postMessage("123", { embeds: [] }, options);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, kind);
      assert.equal(result.status, status);
      if (code !== undefined) assert.equal(result.code, code);
    }
    assert.equal(calls.length, 1, `${status} must not be retried`);
    assert.deepEqual(sleeps, []);
  }
});
