/**
 * Worker entry point.
 *
 * Steps 1–2 of the plan's build order are here: the /interactions route with
 * signature verification and the PING handshake, and (in src/entry.ts) the
 * release-body parser. Everything else is still to come:
 *
 *   POST /interactions     done: PING + verification; commands arrive in step 5
 *   POST /webhooks/github  step 4
 *   GET  /health           done
 */
import { isFromDiscord } from "./discord/verify.ts";

/** Discord interaction and response types used so far. */
const PING = 1;
const PONG = 1;
const CHANNEL_MESSAGE_WITH_SOURCE = 4;
const EPHEMERAL = 64;

export interface Env {
  DISCORD_PUBLIC_KEY: string;
  DISCORD_APPLICATION_ID: string;
  DB: D1Database;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/health") {
      return json({ ok: true, interactions: "ready", commands: "not implemented" });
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

      let interaction: { type?: number };
      try {
        interaction = JSON.parse(rawBody);
      } catch {
        return new Response("Bad request signature.\n", { status: 401 });
      }

      // The handshake Discord sends when the endpoint URL is saved.
      if (interaction.type === PING) {
        return json({ type: PONG });
      }

      // Commands are step 5. Answer as an interaction rather than leaving
      // Discord to show "This interaction failed".
      return json({
        type: CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: "Changelog commands are not wired up yet.",
          flags: EPHEMERAL,
        },
      });
    }

    if (pathname === "/webhooks/github") {
      return new Response("GitHub webhook is not implemented yet (step 4).\n", {
        status: 501,
      });
    }

    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
