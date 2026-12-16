/**
 * One place that turns a failed Discord send into the plan's D1 fields and
 * log lines (section 6, "Failure matrix"). Every failure writes one log line:
 *
 *   404 -> degraded_reason = '404 unknown channel', log project.degraded
 *   403 -> degraded_reason = '403 missing access', log project.degraded
 *   400 -> log embed.invalid, with the violating field
 *   401 -> the REST client already logged discord.unauthorized; nothing here
 *   429 / 5xx / network -> log post.failed
 */
import type { DiscordFailure } from "./discord/rest.ts";
import { logEvent } from "./log.ts";

export function degradedReasonFor(failure: DiscordFailure): string | null {
  if (failure.kind === "not_found") return "404 unknown channel";
  if (failure.kind === "forbidden") return "403 missing access";
  return null;
}

/** `"404 Unknown Channel"`, or just the message when there was no HTTP status. */
export function failureErrorText(failure: DiscordFailure): string {
  return failure.status === null ? failure.message : `${failure.status} ${failure.message}`;
}

export interface FailureLogContext {
  projectId: string;
  channelId: string;
  /** null for failures that are not tied to a changelog entry (e.g. the link sample). */
  entryKey: string | null;
}

export function logSendFailure(context: FailureLogContext, failure: DiscordFailure): void {
  const error = failureErrorText(failure);
  const reason = degradedReasonFor(failure);
  const base = {
    project: context.projectId,
    channel_id: context.channelId,
    ...(context.entryKey ? { entry_key: context.entryKey } : {}),
  };

  if (reason) {
    logEvent("error", "project.degraded", {
      ...base,
      reason,
      status: failure.status,
      error,
    });
    return;
  }

  if (failure.kind === "invalid") {
    logEvent("error", "embed.invalid", {
      ...base,
      field: failure.field ?? null,
      status: failure.status,
      code: failure.code ?? null,
      error,
    });
    return;
  }

  if (failure.kind === "unauthorized") {
    // requestDiscord already logged discord.unauthorized; do not log it twice.
    return;
  }

  logEvent("error", "post.failed", {
    ...base,
    kind: failure.kind,
    status: failure.status,
    error,
  });
}
