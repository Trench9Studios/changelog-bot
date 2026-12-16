/**
 * Structured logging: one JSON object per line, so `wrangler tail` and Workers
 * Logs can read it. Never pass a token, a secret or a full embed body here.
 */
export type LogLevel = "info" | "warn" | "error";

const RESERVED = new Set(["ts", "level", "event"]);

export function logEvent(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!RESERVED.has(key)) safe[key] = value;
  }
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...safe });
  if (level === "info") console.log(line);
  else console.error(line);
}
