/**
 * Worker entry point.
 *
 *   POST /interactions     Ed25519 check, PING, then the five /changelog commands
 *   POST /webhooks/github  HMAC check, release -> entry -> embed -> post
 *   GET  /health           simple liveness answer
 *   cron trigger           catch-up poll for GitHub releases with no webhook
 */
import { isFromDiscord } from "./discord/verify.ts";
import { handleCommandInteraction } from "./commands.ts";
import type { Interaction } from "./commands.ts";
import { isFromGitHub } from "./github/verify.ts";
import { catchUpReleases } from "./catchup.ts";
import { postRelease } from "./posting.ts";
import { findProjectByRepo, recordDelivery } from "./store.ts";
import type { ReleasePayload } from "./entry.ts";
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
  /** Read access to releases in the private repos, used by the cron catch-up. */
  GITHUB_TOKEN?: string;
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

  // The delivery row is a record, not a stop sign: a retry of a failed post
  // has the same GUID and must still be allowed through.
  await recordDelivery(env.DB, deliveryId, event, action);

  const project = await findProjectByRepo(env.DB, repo);
  if (!project) {
    logEvent("info", "webhook.unmapped", { repository: repo, delivery_id: deliveryId });
    return json({ ok: true, ignored: "unmapped" });
  }

  const result = await postRelease(env, project, release);
  if (result.outcome === "sent") {
    return json({ ok: true, status: "sent", message_id: result.messageId });
  }
  if (result.outcome === "posted") {
    return json({ ok: true, status: "deduped" });
  }
  if (result.outcome === "busy") {
    return json({ ok: true, status: "in_progress" });
  }

  // 500 so GitHub keeps the delivery and Devin can redeliver it.
  return json({ ok: false, error: result.error }, 500);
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

  /** Cron trigger: catch up releases that missed their webhook. */
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    await catchUpReleases(env);
  },
} satisfies ExportedHandler<Env>;
