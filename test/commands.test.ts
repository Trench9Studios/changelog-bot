/**
 * Step 5: the five /changelog commands and guild-scoped registration, with
 * real SQLite behind the D1 binding and a fake Discord REST endpoint.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTOCOMPLETE_RESULT,
  CHANGELOG_COMMAND,
  CHANNEL_MESSAGE_WITH_SOURCE,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
  EPHEMERAL,
  buildManualEntry,
  handleCommandInteraction,
  registerCommands,
} from "../src/commands.ts";
import type { Interaction, InteractionOption } from "../src/commands.ts";
import { buildMessage } from "../src/embed.ts";
import type { Project } from "../src/embed.ts";
import { makeTestDb } from "./d1-helper.ts";
import type { TestDb } from "./d1-helper.ts";

const TOKEN = "test-bot-token";
const APP_ID = "1180000000000000000";
const GUILD_ID = "1180000000000000100";
const CHANNEL_ID = "1180000000000000001";
const ROLE_ID = "1180000000000000002";
const ICON =
  "https://raw.githubusercontent.com/trench9studios/signal-drift/main/.github/icon-256.png";

interface Reply {
  type: number;
  data?: {
    content?: string;
    flags?: number;
    embeds?: Array<Record<string, unknown>>;
    allowed_mentions?: unknown;
    choices?: Array<{ name: string; value: string }>;
  };
}

interface RestCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function seededDb(): TestDb {
  const testDb = makeTestDb();
  testDb.raw
    .prepare(
      `INSERT INTO projects (id, display_name, repo, source, channel_id, color, icon_url, ping_role_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "signal-drift",
      "Signal Drift",
      "trench9studios/signal-drift",
      "github_releases",
      CHANNEL_ID,
      3381759,
      ICON,
      ROLE_ID,
    );
  return testDb;
}

function envFor(db: D1Database) {
  return { DISCORD_TOKEN: TOKEN, DISCORD_APPLICATION_ID: APP_ID, DB: db };
}

function command(
  sub: string,
  options: InteractionOption[] = [],
  overrides: Partial<Interaction> = {},
): Interaction {
  return {
    id: "interaction-1",
    application_id: APP_ID,
    type: 2,
    token: "interaction-token",
    guild_id: GUILD_ID,
    member: { permissions: String(1 << 5), user: { id: "user-1" } },
    data: { id: "cmd-1", name: "changelog", options: [{ name: sub, type: 1, options }] },
    ...overrides,
  };
}

function fakeContext() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async settle() {
      await Promise.allSettled(pending);
    },
  };
}

const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;

/** Swaps global fetch and captures the JSON event log while `work` runs. */
async function withFetch<T>(
  respond: (call: RestCall) => Response,
  work: () => Promise<T>,
): Promise<{ result: T; calls: RestCall[]; events: string[] }> {
  const calls: RestCall[] = [];
  const events: string[] = [];
  console.log = (line: unknown) => {
    try {
      events.push(String((JSON.parse(String(line)) as { event?: unknown }).event));
    } catch {
      // ignore non-JSON lines
    }
  };
  console.error = console.log;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: RestCall = {
      url,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  try {
    return { result: await work(), calls, events };
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realError;
  }
}

function okResponse(call: RestCall): Response {
  return call.method === "POST"
    ? Response.json({ id: "message-1" })
    : Response.json({ id: "message-1" });
}

test("the /changelog definition has the five subcommands and their options", () => {
  assert.equal(CHANGELOG_COMMAND.name, "changelog");
  const subs = CHANGELOG_COMMAND.options ?? [];
  assert.deepEqual(
    subs.map((sub) => sub.name),
    ["post", "preview", "list", "link", "ping-role"],
  );
  for (const sub of subs) {
    assert.equal(sub.type, 1);
    assert.ok((sub.options ?? []).some((option) => option.name === "project"));
  }

  const post = subs.find((sub) => sub.name === "post")!;
  assert.deepEqual(
    (post.options ?? []).map((option) => option.name),
    ["project", "version", "summary", "title", "url", "notes", "major"],
  );
  assert.equal(post.options!.find((option) => option.name === "notes")!.max_length, 1500);
  assert.deepEqual(post.options, subs.find((sub) => sub.name === "preview")!.options);

  const link = subs.find((sub) => sub.name === "link")!;
  assert.equal(link.options!.find((option) => option.name === "channel")!.type, 7);
  assert.equal(link.options!.find((option) => option.name === "channel")!.required, true);

  const ping = subs.find((sub) => sub.name === "ping-role")!;
  assert.equal(ping.options!.find((option) => option.name === "role")!.type, 8);
  assert.equal(ping.options!.find((option) => option.name === "role")!.required, undefined);

  const list = subs.find((sub) => sub.name === "list")!;
  const count = list.options!.find((option) => option.name === "count")!;
  assert.equal(count.min_value, 1);
  assert.equal(count.max_value, 10);
});

test("registerCommands PUTs the command to the guild route with the bot token", async () => {
  const { result, calls } = await withFetch(
    () => Response.json([{ id: "1", name: "changelog" }]),
    () => registerCommands({ applicationId: APP_ID, guildId: GUILD_ID, token: TOKEN }),
  );

  assert.deepEqual(result, { ok: true, count: 1, names: ["changelog"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.equal(
    calls[0].url,
    `https://discord.com/api/v10/applications/${APP_ID}/guilds/${GUILD_ID}/commands`,
  );
  assert.equal(calls[0].headers.authorization, `Bot ${TOKEN}`);
  assert.deepEqual(calls[0].body, [CHANGELOG_COMMAND]);
});

test("registerCommands reports a failed registration", async () => {
  const { result } = await withFetch(
    () => Response.json({ message: "Missing Access", code: 50001 }, { status: 403 }),
    () => registerCommands({ applicationId: APP_ID, guildId: GUILD_ID, token: TOKEN }),
  );
  assert.deepEqual(result, { ok: false, status: 403, message: "Missing Access" });
});

test("a caller without Manage Server is refused and nothing changes", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();

  const { result, calls } = await withFetch(
    () => {
      throw new Error("Discord must not be called");
    },
    async () => {
      const noPerm = await handleCommandInteraction(
        command(
          "preview",
          [
            { name: "project", type: 3, value: "signal-drift" },
            { name: "version", type: 3, value: "0.9.5" },
            { name: "summary", type: 3, value: "Summary line." },
          ],
          { member: { permissions: "0" } },
        ),
        envFor(db),
        ctx,
      );
      const noMember = await handleCommandInteraction(
        command(
          "link",
          [
            { name: "project", type: 3, value: "studio-tools" },
            { name: "channel", type: 7, value: "1180000000000000003" },
          ],
          { member: undefined },
        ),
        envFor(db),
        ctx,
      );
      return [noPerm, noMember] as Reply[];
    },
  );
  await settle();

  for (const reply of result) {
    assert.equal(reply.type, CHANNEL_MESSAGE_WITH_SOURCE);
    assert.equal(reply.data?.flags, EPHEMERAL);
    assert.match(reply.data?.content ?? "", /Manage Server/);
  }
  assert.equal(calls.length, 0);
  const count = raw.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number };
  assert.equal(count.n, 1);
});

test("preview renders the exact embed ephemerally and posts nothing", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  const options: InteractionOption[] = [
    { name: "project", type: 3, value: "signal-drift" },
    { name: "version", type: 3, value: "v0.9.5" },
    { name: "summary", type: 3, value: "A small patch." },
    { name: "title", type: 3, value: "Patch notes" },
    { name: "notes", type: 3, value: "### Fixed\n- one bug" },
    { name: "major", type: 5, value: true },
  ];

  const { result, calls } = await withFetch(
    () => {
      throw new Error("Discord must not be called");
    },
    () =>
      handleCommandInteraction(command("preview", options), envFor(db), ctx) as Promise<Reply>,
  );
  await settle();

  assert.equal(result.type, CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal(result.data?.flags, EPHEMERAL);
  assert.equal(calls.length, 0);
  assert.equal(result.data?.content, `<@&${ROLE_ID}>`);
  assert.deepEqual(result.data?.allowed_mentions, { parse: [] });

  const embed = result.data!.embeds![0];
  const project: Project = {
    id: "signal-drift",
    displayName: "Signal Drift",
    channelId: CHANNEL_ID,
    color: 3381759,
    iconUrl: ICON,
    pingRoleId: ROLE_ID,
    repo: "trench9studios/signal-drift",
    source: "github_releases",
  };
  const expected = buildMessage(
    buildManualEntry({
      projectId: "signal-drift",
      version: "0.9.5",
      summary: "A small patch.",
      title: "Patch notes",
      notes: "### Fixed\n- one bug",
      major: true,
      date: String(embed.timestamp),
    }),
    project,
  ).payload.embeds[0];
  assert.deepEqual(embed, expected);

  const posts = raw.prepare("SELECT COUNT(*) AS n FROM posts").get() as { n: number };
  assert.equal(posts.n, 0);
});

test("post defers, posts the embed once, and refuses the same version again", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  const options: InteractionOption[] = [
    { name: "project", type: 3, value: "signal-drift" },
    { name: "version", type: 3, value: "0.9.5" },
    { name: "summary", type: 3, value: "A manual post." },
    { name: "title", type: 3, value: "Manual entry" },
  ];

  const { calls } = await withFetch(okResponse, async () => {
    const deferred = (await handleCommandInteraction(
      command("post", options),
      envFor(db),
      ctx,
    )) as Reply;
    // Answered type 5 before any REST call goes out.
    assert.equal(deferred.type, DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    assert.equal(deferred.data?.flags, EPHEMERAL);
    await settle();
    return deferred;
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`);
  assert.equal(calls[0].headers.authorization, `Bot ${TOKEN}`);
  const embed = (calls[0].body!.embeds as Array<Record<string, unknown>>)[0];
  assert.equal(embed.title, "Manual entry · v0.9.5");
  assert.equal(embed.description, "A manual post.");

  assert.equal(calls[1].method, "PATCH");
  assert.equal(
    calls[1].url,
    `https://discord.com/api/v10/webhooks/${APP_ID}/interaction-token/messages/@original`,
  );
  assert.equal("authorization" in calls[1].headers, false);
  assert.match(String(calls[1].body!.content), /Posted Signal Drift v0\.9\.5/);

  const row = raw
    .prepare("SELECT state, message_id FROM posts WHERE entry_key = 'manual:0.9.5'")
    .get() as { state: string; message_id: string };
  assert.deepEqual({ ...row }, { state: "posted", message_id: "message-1" });

  // Second post of the same version: only the original response is edited.
  const second = await withFetch(okResponse, async () => {
    await handleCommandInteraction(
      command("post", options, { id: "interaction-2" }),
      envFor(db),
      ctx,
    );
    await settle();
  });
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0].method, "PATCH");
  assert.match(String(second.calls[0].body!.content), /already posted/);
});

test("post failures edit the original response and mark the project degraded", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  const options: InteractionOption[] = [
    { name: "project", type: 3, value: "signal-drift" },
    { name: "version", type: 3, value: "0.9.5" },
    { name: "summary", type: 3, value: "A manual post." },
  ];

  const { calls, events } = await withFetch(
    (call) =>
      call.method === "POST"
        ? Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 })
        : Response.json({ id: "orig" }),
    async () => {
      await handleCommandInteraction(command("post", options), envFor(db), ctx);
      await settle();
    },
  );

  assert.equal(calls.length, 2); // no retry loop on 404
  assert.deepEqual(events, ["project.degraded"]); // one log line
  assert.match(String(calls[1].body!.content), /Could not post v0\.9\.5: 404 Unknown Channel/);

  const post = raw
    .prepare("SELECT state, error FROM posts WHERE entry_key = 'manual:0.9.5'")
    .get() as { state: string; error: string };
  assert.equal(post.state, "failed");
  assert.match(post.error, /404/);
  const project = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = 'signal-drift'")
    .get() as { degraded_reason: string };
  assert.equal(project.degraded_reason, "404 unknown channel");
});

test("post failure paths log one line each and never retry", async () => {
  const scenarios = [
    {
      status: 401,
      body: { code: 0, message: "401: Unauthorized" },
      event: "discord.unauthorized",
      degraded: null,
    },
    {
      status: 403,
      body: { code: 50001, message: "Missing Access" },
      event: "project.degraded",
      degraded: "403 missing access",
    },
    {
      status: 400,
      body: {
        code: 50035,
        message: "Invalid Form Body",
        errors: { embeds: { "0": { title: { _errors: [{ message: "too long" }] } } } },
      },
      event: "embed.invalid",
      degraded: null,
    },
  ];

  for (const scenario of scenarios) {
    const { db, raw } = seededDb();
    const { ctx, settle } = fakeContext();
    const failed = await withFetch(
      (call) =>
        call.method === "POST"
          ? Response.json(scenario.body, { status: scenario.status })
          : Response.json({ id: "orig" }),
      async () => {
        await handleCommandInteraction(
          command("post", [
            { name: "project", type: 3, value: "signal-drift" },
            { name: "version", type: 3, value: "0.9.5" },
            { name: "summary", type: 3, value: "A manual post." },
          ]),
          envFor(db),
          ctx,
        );
        await settle();
      },
    );

    assert.equal(failed.calls.length, 2, `status ${scenario.status}: one POST, one PATCH`);
    assert.deepEqual(failed.events, [scenario.event]);
    assert.match(String(failed.calls[1].body!.content), /Could not post v0\.9\.5/);

    const post = raw
      .prepare("SELECT state FROM posts WHERE entry_key = 'manual:0.9.5'")
      .get() as { state: string };
    assert.equal(post.state, "failed");
    const project = raw
      .prepare("SELECT degraded_reason FROM projects WHERE id = 'signal-drift'")
      .get() as { degraded_reason: string | null };
    assert.equal(project.degraded_reason, scenario.degraded);
  }
});

test("link clears a degraded reason when the sample post works", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  raw
    .prepare("UPDATE projects SET degraded_reason = '404 unknown channel' WHERE id = 'signal-drift'")
    .run();

  const { calls } = await withFetch(okResponse, async () => {
    await handleCommandInteraction(
      command("link", [
        { name: "project", type: 3, value: "signal-drift" },
        { name: "channel", type: 7, value: CHANNEL_ID },
      ]),
      envFor(db),
      ctx,
    );
    await settle();
  });

  assert.equal(calls.length, 2);
  const row = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = 'signal-drift'")
    .get() as { degraded_reason: string | null };
  assert.equal(row.degraded_reason, null);
});

test("post and preview reject bad options with an ephemeral error", async () => {
  const { db } = seededDb();
  const { ctx, settle } = fakeContext();
  const cases: InteractionOption[][] = [
    [{ name: "project", type: 3, value: "nope" }, { name: "version", type: 3, value: "0.9.5" }, { name: "summary", type: 3, value: "Summary line." }],
    [{ name: "project", type: 3, value: "signal-drift" }, { name: "version", type: 3, value: "bad version!" }, { name: "summary", type: 3, value: "Summary line." }],
    [{ name: "project", type: 3, value: "signal-drift" }, { name: "version", type: 3, value: "0.9.5" }, { name: "summary", type: 3, value: "Summary line." }, { name: "url", type: 3, value: "http://example.com" }],
  ];

  for (const options of cases) {
    const reply = (await handleCommandInteraction(
      command("post", options),
      envFor(db),
      ctx,
    )) as Reply;
    assert.equal(reply.type, CHANNEL_MESSAGE_WITH_SOURCE);
    assert.equal(reply.data?.flags, EPHEMERAL);
    assert.ok((reply.data?.content ?? "").length > 0);
  }
  await settle();
});

test("list shows recent posted entries with jump links and degraded notes", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  const insert = raw.prepare(
    `INSERT INTO posts (project_id, entry_key, version, title, entry_url, channel_id, state, message_id, posted_at)
     VALUES (?, ?, ?, ?, ?, ?, 'posted', ?, ?)`,
  );
  insert.run("signal-drift", "release:1", "0.9.4", "New lighting pass", null, CHANNEL_ID, "555", "2026-12-06 18:30:00");
  insert.run("signal-drift", "release:2", "0.9.3", "Older entry", null, CHANNEL_ID, "444", "2026-12-01 10:00:00");

  const { result } = await withFetch(
    () => {
      throw new Error("Discord must not be called");
    },
    async () => {
      const reply = (await handleCommandInteraction(
        command("list", [{ name: "count", type: 4, value: 2 }]),
        envFor(db),
        ctx,
      )) as Reply;
      const scoped = (await handleCommandInteraction(
        command("list", [{ name: "project", type: 3, value: "signal-drift" }]),
        envFor(db),
        ctx,
      )) as Reply;
      return { reply, scoped };
    },
  );
  await settle();

  const content = result.reply.data?.content ?? "";
  assert.equal(result.reply.data?.flags, EPHEMERAL);
  assert.ok(content.includes("Signal Drift v0.9.4"));
  assert.ok(
    content.includes(
      `[New lighting pass](https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}/555)`,
    ),
  );
  assert.ok(content.includes("2026-12-06"));
  assert.ok(!content.includes("degraded"));

  raw.prepare("UPDATE projects SET degraded_reason = '404 unknown channel' WHERE id = 'signal-drift'").run();
  const degraded = await withFetch(
    () => {
      throw new Error("Discord must not be called");
    },
    () =>
      handleCommandInteraction(
        command("list", [{ name: "project", type: 3, value: "signal-drift" }]),
        envFor(db),
        ctx,
      ) as Promise<Reply>,
  );
  assert.match(degraded.result.data?.content ?? "", /degraded \(404 unknown channel\)/);
});

test("link saves the mapping and posts a sample embed to the channel", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  const options: InteractionOption[] = [
    { name: "project", type: 3, value: "studio-tools" },
    { name: "channel", type: 7, value: "1180000000000000003" },
    { name: "color", type: 3, value: "#E8A33D" },
  ];

  const { result, calls } = await withFetch(okResponse, async () => {
    const deferred = (await handleCommandInteraction(
      command("link", options),
      envFor(db),
      ctx,
    )) as Reply;
    assert.equal(deferred.type, DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    await settle();
    return deferred;
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://discord.com/api/v10/channels/1180000000000000003/messages");
  const sample = (calls[0].body!.embeds as Array<Record<string, unknown>>)[0];
  assert.equal(sample.color, 0xe8a33d);
  assert.equal(sample.title, "Changelog linked");
  assert.equal(calls[1].method, "PATCH");
  assert.match(String(calls[1].body!.content), /Linked Studio Tools \(studio-tools\)/);
  assert.deepEqual(result, { type: DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: EPHEMERAL } });

  const row = raw
    .prepare("SELECT display_name, source, repo, color, channel_id, degraded_reason FROM projects WHERE id = 'studio-tools'")
    .get() as Record<string, unknown>;
  assert.deepEqual(
    { ...row },
    {
      display_name: "Studio Tools",
      source: "manual",
      repo: null,
      color: 0xe8a33d,
      channel_id: "1180000000000000003",
      degraded_reason: null,
    },
  );
});

test("link marks the project degraded when the sample post gets 404", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();

  const { calls } = await withFetch(
    (call) =>
      call.method === "POST"
        ? Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 })
        : Response.json({ id: "orig" }),
    async () => {
      await handleCommandInteraction(
        command("link", [
          { name: "project", type: 3, value: "studio-tools" },
          { name: "channel", type: 7, value: "1180000000000000003" },
        ]),
        envFor(db),
        ctx,
      );
      await settle();
    },
  );

  assert.equal(calls.length, 2); // one POST, one PATCH, no retry on 404
  assert.match(String(calls[1].body!.content), /sample post failed: 404 Unknown Channel/);
  const row = raw
    .prepare("SELECT degraded_reason FROM projects WHERE id = 'studio-tools'")
    .get() as { degraded_reason: string };
  assert.equal(row.degraded_reason, "404 unknown channel");
});

test("link validates its options and refuses a repo already linked elsewhere", async () => {
  const { db } = seededDb();
  const { ctx, settle } = fakeContext();
  const cases: InteractionOption[][] = [
    [{ name: "project", type: 3, value: "Not A Slug" }, { name: "channel", type: 7, value: "1180000000000000003" }],
    [{ name: "project", type: 3, value: "studio-tools" }, { name: "channel", type: 7, value: "123" }],
    [{ name: "project", type: 3, value: "studio-tools" }, { name: "channel", type: 7, value: "1180000000000000003" }, { name: "color", type: 3, value: "orange" }],
    [{ name: "project", type: 3, value: "studio-tools" }, { name: "channel", type: 7, value: "1180000000000000003" }, { name: "repo", type: 3, value: "trench9studios/signal-drift" }],
  ];
  for (const options of cases) {
    const reply = (await handleCommandInteraction(
      command("link", options),
      envFor(db),
      ctx,
    )) as Reply;
    assert.equal(reply.type, CHANNEL_MESSAGE_WITH_SOURCE);
    assert.equal(reply.data?.flags, EPHEMERAL);
  }
  await settle();
});

test("ping-role sets and clears the role on an existing project", async () => {
  const { db, raw } = seededDb();
  const { ctx, settle } = fakeContext();
  const newRole = "1180000000000000999";

  const set = (await handleCommandInteraction(
    command("ping-role", [
      { name: "project", type: 3, value: "signal-drift" },
      { name: "role", type: 8, value: newRole },
    ]),
    envFor(db),
    ctx,
  )) as Reply;
  assert.equal(set.type, CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal(set.data?.flags, EPHEMERAL);
  assert.ok((set.data?.content ?? "").includes(`<@&${newRole}>`));
  let row = raw
    .prepare("SELECT ping_role_id FROM projects WHERE id = 'signal-drift'")
    .get() as { ping_role_id: string | null };
  assert.equal(row.ping_role_id, newRole);

  const cleared = (await handleCommandInteraction(
    command("ping-role", [{ name: "project", type: 3, value: "signal-drift" }]),
    envFor(db),
    ctx,
  )) as Reply;
  assert.match(cleared.data?.content ?? "", /Role ping cleared/);
  row = raw
    .prepare("SELECT ping_role_id FROM projects WHERE id = 'signal-drift'")
    .get() as { ping_role_id: string | null };
  assert.equal(row.ping_role_id, null);

  const unknown = (await handleCommandInteraction(
    command("ping-role", [{ name: "project", type: 3, value: "nope" }]),
    envFor(db),
    ctx,
  )) as Reply;
  assert.match(unknown.data?.content ?? "", /Unknown project/);
  await settle();
});

test("autocomplete lists matching project slugs", async () => {
  const { db } = seededDb();
  const { ctx } = fakeContext();
  const interaction: Interaction = {
    ...command("post"),
    type: 4,
    data: {
      name: "changelog",
      options: [
        {
          name: "post",
          type: 1,
          options: [{ name: "project", type: 3, value: "sig", focused: true }],
        },
      ],
    },
  };

  const { result } = await withFetch(
    () => {
      throw new Error("Discord must not be called");
    },
    () => handleCommandInteraction(interaction, envFor(db), ctx) as Promise<Reply>,
  );
  assert.equal(result.type, AUTOCOMPLETE_RESULT);
  assert.deepEqual(result.data?.choices, [
    { name: "Signal Drift (signal-drift)", value: "signal-drift" },
  ]);
});

test("the /interactions route handles a signed /changelog preview", async () => {
  const { db } = seededDb();
  const { default: worker } = await import("../src/index.ts");
  const { generateKeyPairSync, sign } = await import("node:crypto");

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("hex");

  const body = JSON.stringify(
    command("preview", [
      { name: "project", type: 3, value: "signal-drift" },
      { name: "version", type: 3, value: "0.9.5" },
      { name: "summary", type: 3, value: "A small patch." },
    ]),
  );
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  const request = new Request("https://worker.example/interactions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-ed25519": signature,
      "x-signature-timestamp": timestamp,
    },
    body,
  });

  const realConsoleLog = console.log;
  console.log = () => {};
  console.error = () => {};
  try {
    const response = await worker.fetch(
      request,
      {
        DISCORD_PUBLIC_KEY: publicKeyHex,
        DISCORD_APPLICATION_ID: APP_ID,
        DISCORD_TOKEN: TOKEN,
        GITHUB_WEBHOOK_SECRETS: "",
        DB: db,
      },
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    assert.equal(response.status, 200);
    const reply = (await response.json()) as Reply;
    assert.equal(reply.type, CHANNEL_MESSAGE_WITH_SOURCE);
    assert.equal(reply.data?.flags, EPHEMERAL);
    assert.equal(reply.data?.embeds?.[0]?.title, "Version 0.9.5 · v0.9.5");
  } finally {
    console.log = realConsoleLog;
    console.error = realError;
  }
});
