/**
 * Worker entry point.
 *
 *   POST /interactions     Ed25519 check, PING, then the five /changelog commands
 *   POST /webhooks/github  HMAC check, release -> entry -> embed -> post
 *   GET  /health           simple liveness answer
 */
import { isFromDiscord } from "./discord/verify.ts";
import { handleCommandInteraction } from "./commands.ts";
import type { Interaction } from "./commands.ts";
import { isFromGitHub } from "./github/verify.ts";
import { postMessage } from "./discord/rest.ts";
import {
  claimPost,
  findProjectByRepo,
  markFailed,
  markPosted,
  recordDelivery,
} from "./store.ts";
import { entryFromRelease } from "./entry.ts";
import type { ReleasePayload } from "./entry.ts";
import { buildMessage } from "./embed.ts";
import { logEvent } from "./log.ts";

/** Discord interaction and response types used so far. */
const PING = 1;
const PONG = 1;
const CHANNEL_MESSAGE_WITH_SOURCE = 4;
const EPHEMERAL = 64;

/** Used when the runtime gives no ExecutionContext (tests); production passes one. */
const inlineContext = {
  waitUntil: (promise: Promise<unknown>) => {
    void promise.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

export interface Env {
  DISCORD_PUBLIC_KEY: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_TOKEN: string;
  GITHUB_WEBHOOK_SECRETS: string;
  DB: D1Database;
}

interface GitHubReleaseWebhook {
  action?: string;
  release?: ReleasePayload;
  repository?: { full_name?: string };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed\n", {
      status: 405,
      headers: { allow: "POST" },
    });
  }

  // Read once, verify the exact bytes, parse only afterwards.
  const rawBody = await request.text();
  if (!(await isFromGitHub(request, rawBody, env.GITHUB_WEBHOOK_SECRETS))) {
    return new Response("Bad request signature.\n", { status: 401 });
  }

  const event = request.headers.get("x-github-event") ?? "";
  const deliveryId = request.headers.get("x-github-delivery");
  if (!deliveryId) {
    return json({ ok: false, error: "missing x-github-delivery" }, 400);
  }

  let webhook: GitHubReleaseWebhook;
  try {
    webhook = JSON.parse(rawBody) as GitHubReleaseWebhook;
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }

  const action = typeof webhook.action === "string" ? webhook.action : null;
  logEvent("info", "webhook.received", {
    github_event: event,
    action,
    delivery_id: deliveryId,
  });

  if (event === "ping") return json({ ok: true, event: "ping" });
  if (event !== "release") return json({ ok: true, ignored: "event" });

  // `created`, `edited`, `deleted` and `unpublished` never post.
  if (action !== "published" && action !== "released") {
    return json({ ok: true, ignored: "action" });
  }

  const release = webhook.release;
  const repo = webhook.repository?.full_name ?? release?.repository?.full_name;
  if (!release || typeof release.id !== "number" || !repo) {
    return json({ ok: false, error: "missing release or repository" }, 400);
  }

  const started = Date.now();

  // The delivery row is a record, not a stop sign: a retry of a failed post
  // has the same GUID and must still be allowed through.
  await recordDelivery(env.DB, deliveryId, event, action);

  const project = await findProjectByRepo(env.DB, repo);
  if (!project) {
    logEvent("info", "webhook.unmapped", { repository: repo, delivery_id: deliveryId });
    return json({ ok: true, ignored: "unmapped" });
  }

  const entry = entryFromRelease(release, project.id);
  const entryKey = `release:${release.id}`;

  const claim = await claimPost(env.DB, {
    projectId: project.id,
    entryKey,
    version: entry.version,
    title: entry.title,
    entryUrl: entry.url ?? null,
    channelId: project.channelId,
  });

  if (claim.outcome === "posted") {
    logEvent("info", "post.deduped", {
      project: project.id,
      entry_key: entryKey,
      state: "posted",
      message_id: claim.messageId,
    });
    return json({ ok: true, status: "deduped" });
  }
  if (claim.outcome === "busy") {
    logEvent("info", "post.deduped", {
      project: project.id,
      entry_key: entryKey,
      state: "claimed",
    });
    return json({ ok: true, status: "in_progress" });
  }

  const rendered = buildMessage(entry, project);
  if (rendered.trimmed) {
    logEvent("info", "embed.trimmed", {
      project: project.id,
      entry_key: entryKey,
      chars: rendered.chars,
    });
  }

  const sent = await postMessage(project.channelId, rendered.payload, {
    token: env.DISCORD_TOKEN,
  });

  if (sent.ok) {
    await markPosted(env.DB, {
      projectId: project.id,
      entryKey,
      messageId: sent.messageId,
    });
    logEvent("info", "post.sent", {
      project: project.id,
      entry_key: entryKey,
      channel_id: project.channelId,
      message_id: sent.messageId,
      chars: rendered.chars,
      ms: Date.now() - started,
    });
    return json({ ok: true, status: "sent", message_id: sent.messageId });
  }

  const error = sent.status === null ? sent.message : `${sent.status} ${sent.message}`;
  const degradedReason =
    sent.kind === "not_found"
      ? "404 unknown channel"
      : sent.kind === "forbidden"
        ? "403 missing access"
        : null;

  await markFailed(env.DB, {
    projectId: project.id,
    entryKey,
    error,
    degradedReason,
  });

  if (sent.kind === "invalid") {
    logEvent("error", "embed.invalid", {
      project: project.id,
      entry_key: entryKey,
      field: sent.field ?? null,
      error,
    });
  }
  if (degradedReason) {
    logEvent("error", "project.degraded", {
      project: project.id,
      channel_id: project.channelId,
      reason: degradedReason,
    });
  }
  logEvent("error", "post.failed", {
    project: project.id,
    entry_key: entryKey,
    channel_id: project.channelId,
    error,
  });
  // 500 so GitHub keeps the delivery and Devin can redeliver it.
  return json({ ok: false, error }, 500);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/health") {
      return json({ ok: true, interactions: "ready", webhooks: "ready" });
    }

    if (pathname === "/interactions") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed\n", {
          status: 405,
          headers: { allow: "POST" },
        });
      }

      // Read once, verify the exact bytes, parse only afterwards.
      const rawBody = await request.text();
      if (!(await isFromDiscord(request, rawBody, env.DISCORD_PUBLIC_KEY))) {
        return new Response("Bad request signature.\n", { status: 401 });
      }

      let interaction: Interaction;
      try {
        interaction = JSON.parse(rawBody) as Interaction;
      } catch {
        return new Response("Bad request signature.\n", { status: 401 });
      }

      // The handshake Discord sends when the endpoint URL is saved.
      if (interaction.type === PING) {
        return json({ type: PONG });
      }

      logEvent("info", "interaction.received", {
        type: interaction.type,
        command: interaction.data?.name ?? null,
      });

      try {
        return json(await handleCommandInteraction(interaction, env, ctx ?? inlineContext));
      } catch (error) {
        logEvent("error", "interaction.failed", {
          type: interaction.type,
          command: interaction.data?.name ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        return json({
          type: CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: "Something went wrong. Check the Worker logs.",
            flags: EPHEMERAL,
            allowed_mentions: { parse: [] },
          },
        });
      }
    }

    if (pathname === "/webhooks/github") {
      return handleGitHubWebhook(request, env);
    }

    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
