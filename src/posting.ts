/**
 * Shared release posting path for the GitHub webhook and the scheduled catch-up.
 *
 * The claim/commit protocol in store.ts is the double-post guard: whichever
 * caller claims `release:<id>` first posts it; the other sees posted or busy.
 */
import { buildMessage } from "./embed.ts";
import type { Project } from "./embed.ts";
import { postMessage } from "./discord/rest.ts";
import type { DiscordFailure } from "./discord/rest.ts";
import { entryFromRelease } from "./entry.ts";
import type { ReleasePayload } from "./entry.ts";
import { degradedReasonFor, failureErrorText, logSendFailure } from "./failures.ts";
import { logEvent } from "./log.ts";
import { claimPost, markFailed, markPosted } from "./store.ts";

export interface PostingEnv {
  DB: D1Database;
  DISCORD_TOKEN: string;
}

export type ReleasePostResult =
  | { outcome: "posted"; messageId: string | null }
  | { outcome: "busy" }
  | { outcome: "sent"; messageId: string }
  | { outcome: "failed"; error: string; failure: DiscordFailure };

/** Claims, renders and posts one GitHub release; handles all failure logging. */
export async function postRelease(
  env: PostingEnv,
  project: Project,
  release: ReleasePayload,
  options: { via?: "catchup" } = {},
): Promise<ReleasePostResult> {
  const started = Date.now();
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
    return { outcome: "posted", messageId: claim.messageId };
  }
  if (claim.outcome === "busy") {
    logEvent("info", "post.deduped", {
      project: project.id,
      entry_key: entryKey,
      state: "claimed",
    });
    return { outcome: "busy" };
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
      ...(options.via ? { via: options.via } : {}),
    });
    return { outcome: "sent", messageId: sent.messageId };
  }

  const error = failureErrorText(sent);
  const degradedReason = degradedReasonFor(sent);
  await markFailed(env.DB, {
    projectId: project.id,
    entryKey,
    error,
    degradedReason,
  });
  logSendFailure({ projectId: project.id, channelId: project.channelId, entryKey }, sent);
  return { outcome: "failed", error, failure: sent };
}
