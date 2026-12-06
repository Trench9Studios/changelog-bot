/**
 * Worker entry point.
 *
 * STUB. The bot is not implemented yet — this file only proves the skeleton
 * boots. Planned routes, from the plan's layout:
 *
 *   POST /interactions     Discord slash commands (Ed25519 signature verified)
 *   POST /webhooks/github  GitHub `release` webhook (HMAC-SHA256 verified)
 *   GET  /health           liveness check
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/health") {
      return Response.json({ ok: true, implemented: false });
    }

    return new Response("Not implemented yet — see README.md\n", { status: 501 });
  },
} satisfies ExportedHandler;
