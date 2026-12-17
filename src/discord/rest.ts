/**
 * Discord REST calls with the bot token.
 *
 * Only what the bot needs: post one message to one channel, and edit the
 * original ephemeral response of an interaction. The retry rules come from
 * plan section 6 ("Rate limits, honestly"):
 *
 *   - 429: wait `retry_after` (fractional seconds) and retry once.
 *   - 5xx or network error: 3 attempts in total, with 250 ms then 1 s backoff
 *     (+jitter) between them. (The plan's ladder tops out at 3 s; a third
 *     attempt never waits that long.)
 *   - 400, 401, 403, 404: never retried. A retry loop on a broken channel or a
 *     bad token only burns Discord's invalid-request budget.
 *
 * The token goes only in the Authorization header and is never logged.
 */
import { logEvent } from "../log.ts";

export const API_BASE = "https://discord.com/api/v10";
export const USER_AGENT = "DiscordBot (https://trench9.studio, 1.0)";
/** Delays before retry 1, 2 and 3 after a 5xx or network error. */
export const RETRY_DELAYS_MS = [250, 1000, 3000] as const;
/** Total tries for a 5xx or network error: first try + 2 retries. */
export const MAX_ATTEMPTS = 3;
/**
 * Waits before retrying an edit of the original interaction response when
 * Discord answers 404. HTTP interaction follow-ups can briefly return 404
 * before Discord has registered the deferred response.
 */
export const ORIGINAL_RETRY_DELAYS_MS = [400, 1000, 2000, 3000] as const;

export type SendFailureKind =
  | "unauthorized"
  | "invalid"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "server"
  | "network";

export interface DiscordFailure {
  ok: false;
  kind: SendFailureKind;
  status: number | null;
  code?: number;
  message: string;
  /** Dotted path of the first invalid field on a 400, e.g. `embeds.0.title`. */
  field?: string;
  retryAfterMs?: number;
}

export type SendResult = { ok: true; messageId: string } | DiscordFailure;

export interface SendOptions {
  token: string;
  /** Test seams; the defaults are the real fetch, a real timer and Math.random. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  apiBase?: string;
  userAgent?: string;
}

interface ErrorBody {
  id?: string;
  code?: number;
  message?: string;
  retry_after?: number;
  errors?: unknown;
}

type RawResult = { ok: true; status: number; body: ErrorBody } | DiscordFailure;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jittered(ms: number, random: () => number): number {
  // ±20% around the base delay.
  return Math.round(ms * (0.8 + random() * 0.4));
}

function firstErrorField(errors: unknown, prefix = ""): string | undefined {
  if (!errors || typeof errors !== "object") return undefined;
  const record = errors as Record<string, unknown>;
  if (Array.isArray(record._errors) && prefix) return prefix;
  for (const [key, value] of Object.entries(record)) {
    if (key === "_errors") continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const found = firstErrorField(value, path);
    if (found) return found;
  }
  return undefined;
}

function retryAfterMs(response: Response, body: ErrorBody): number {
  const seconds =
    typeof body.retry_after === "number"
      ? body.retry_after
      : Number(response.headers.get("x-ratelimit-reset-after") ?? "");
  if (!Number.isFinite(seconds) || seconds < 0) return 1000;
  return Math.ceil(seconds * 1000);
}

/** One request with the plan's retry rules. Never logs headers or tokens. */
async function requestDiscord(
  url: string,
  method: string,
  headers: Record<string, string>,
  bodyText: string,
  options: Pick<SendOptions, "fetch" | "sleep" | "random">,
): Promise<RawResult> {
  const doFetch = options.fetch ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;

  let attempt = 0;
  let rateLimitRetried = false;
  let serverFailures = 0;

  for (;;) {
    attempt += 1;
    let response: Response;
    try {
      response = await doFetch(url, { method, headers, body: bodyText });
    } catch (error) {
      if (attempt < MAX_ATTEMPTS) {
        const delay = jittered(RETRY_DELAYS_MS[serverFailures], random);
        serverFailures += 1;
        await sleep(delay);
        continue;
      }
      return { ok: false, kind: "network", status: null, message: errorMessage(error) };
    }

    if (response.ok) {
      let body: ErrorBody = {};
      try {
        body = (await response.json()) as ErrorBody;
      } catch {
        // a 2xx with no JSON body is answered below
      }
      return { ok: true, status: response.status, body };
    }

    const status = response.status;
    let body: ErrorBody = {};
    try {
      body = (await response.json()) as ErrorBody;
    } catch {
      // a non-JSON error body is fine; status is enough
    }
    const code = typeof body.code === "number" ? body.code : undefined;
    const message = body.message ?? `HTTP ${status}`;

    if (status === 429) {
      const waitMs = retryAfterMs(response, body);
      logEvent("warn", "discord.rate_limited", {
        status,
        retry_after_ms: waitMs,
        attempt,
      });
      if (!rateLimitRetried) {
        rateLimitRetried = true;
        await sleep(waitMs);
        continue;
      }
      return { ok: false, kind: "rate_limited", status, code, message, retryAfterMs: waitMs };
    }

    if (status === 401) {
      logEvent("error", "discord.unauthorized", { status });
      return { ok: false, kind: "unauthorized", status, code, message };
    }

    if (status === 400) {
      const field = firstErrorField(body.errors);
      return {
        ok: false,
        kind: "invalid",
        status,
        code,
        message,
        ...(field ? { field } : {}),
      };
    }

    if (status === 403) return { ok: false, kind: "forbidden", status, code, message };
    if (status === 404) return { ok: false, kind: "not_found", status, code, message };

    if (status >= 500) {
      if (attempt < MAX_ATTEMPTS) {
        const delay = jittered(RETRY_DELAYS_MS[serverFailures], random);
        serverFailures += 1;
        await sleep(delay);
        continue;
      }
      return { ok: false, kind: "server", status, code, message };
    }

    // Any other 4xx: a bug or a bad request, never retried.
    return { ok: false, kind: "invalid", status, code, message };
  }
}

/** Posts one message payload to one channel. */
export async function postMessage(
  channelId: string,
  payload: unknown,
  options: SendOptions,
): Promise<SendResult> {
  const url = `${options.apiBase ?? API_BASE}/channels/${channelId}/messages`;
  const headers = {
    authorization: `Bot ${options.token}`,
    "content-type": "application/json",
    "user-agent": options.userAgent ?? USER_AGENT,
  };

  const result = await requestDiscord(url, "POST", headers, JSON.stringify(payload), options);
  if (!result.ok) return result;

  if (typeof result.body.id === "string" && result.body.id.length > 0) {
    return { ok: true, messageId: result.body.id };
  }
  return {
    ok: false,
    kind: "server",
    status: result.status,
    message: "Discord response had no message id",
  };
}

/**
 * Edits the original ephemeral response of an interaction
 * (`PATCH /webhooks/{application_id}/{interaction_token}/messages/@original`).
 * No bot token here: the interaction token is the credential, and it is never
 * logged.
 */
export async function editOriginalResponse(
  applicationId: string,
  interactionToken: string,
  payload: unknown,
  options: Pick<SendOptions, "fetch" | "sleep" | "random" | "apiBase" | "userAgent"> = {},
): Promise<{ ok: true } | DiscordFailure> {
  const url = `${options.apiBase ?? API_BASE}/webhooks/${applicationId}/${interactionToken}/messages/@original`;
  const headers = {
    "content-type": "application/json",
    "user-agent": options.userAgent ?? USER_AGENT,
  };
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const bodyText = JSON.stringify(payload);
  let result = await requestDiscord(url, "PATCH", headers, bodyText, options);
  for (const delay of ORIGINAL_RETRY_DELAYS_MS) {
    if (result.ok || !isRetryableOriginalEdit(result)) break;
    await sleep(delay);
    result = await requestDiscord(url, "PATCH", headers, bodyText, options);
  }
  return result.ok ? { ok: true } : result;
}

/** 404 Unknown Webhook and 401 Invalid Webhook Token can be transient right after a defer. */
function isRetryableOriginalEdit(failure: DiscordFailure): boolean {
  if (failure.kind === "not_found") return true;
  return failure.kind === "unauthorized" && failure.code === 50027;
}
