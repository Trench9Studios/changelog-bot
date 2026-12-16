/**
 * The five `/changelog` slash commands (plan section 4) and their
 * guild-scoped registration.
 *
 *   post       post a manual entry now (deferred, then edits the original)
 *   preview    render the exact embed, ephemeral, posts nothing
 *   list       last N posted entries with jump links, ephemeral
 *   link       create/update a project -> channel mapping + sample post (deferred)
 *   ping-role  set or clear the role pinged on major entries
 *
 * Every command requires Manage Server (0x20) in the guild, because this is a
 * one-owner server. `post` and `link` call the Discord REST API, so they answer
 * type 5 (deferred, ephemeral) at once and finish through the interaction
 * webhook. `preview`, `list` and `ping-role` only read or write D1 and answer
 * type 4 directly.
 */
import { buildMessage } from "./embed.ts";
import type { MessagePayload, Project } from "./embed.ts";
import { LIMITS, normalizeVersion, parseReleaseBody, truncate } from "./entry.ts";
import type { Entry } from "./entry.ts";
import { API_BASE, editOriginalResponse, postMessage, USER_AGENT } from "./discord/rest.ts";
import type { DiscordFailure } from "./discord/rest.ts";
import { logEvent } from "./log.ts";
import {
  claimPost,
  findProjectByRepo,
  getProject,
  linkProject,
  listProjects,
  listRecentPosts,
  markFailed,
  markPosted,
  setDegradedReason,
  setPingRole,
} from "./store.ts";
import type { StoredProject } from "./store.ts";

/** The parts of the Worker env the commands read. */
export interface CommandEnv {
  DISCORD_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  DB: D1Database;
}

export interface InteractionOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: InteractionOption[];
  focused?: boolean;
}

export interface InteractionData {
  id?: string;
  name?: string;
  options?: InteractionOption[];
}

export interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  member?: { permissions?: string; user?: { id?: string } };
  data?: InteractionData;
}

export const INTERACTION_APPLICATION_COMMAND = 2;
export const INTERACTION_APPLICATION_COMMAND_AUTOCOMPLETE = 4;

/** Interaction callback types. */
export const CHANNEL_MESSAGE_WITH_SOURCE = 4;
export const DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE = 5;
export const AUTOCOMPLETE_RESULT = 8;
/** Message flag: only the caller can see the reply. */
export const EPHEMERAL = 64;

const MANAGE_SERVER = 1n << 5n;
const DEFAULT_COLOR = 0x5865f2;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SNOWFLAKE_PATTERN = /^[0-9]{17,20}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEX_COLOR_PATTERN = /^#([0-9a-fA-F]{6})$/;

function isHttpsUrl(value: string): boolean {
  return value.startsWith("https://") && value.length <= 512;
}

function ephemeral(content: string) {
  return {
    type: CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content,
      flags: EPHEMERAL,
      allowed_mentions: { parse: [] },
    },
  };
}

function canManageServer(interaction: Interaction): boolean {
  const raw = interaction.member?.permissions;
  if (!raw) return false;
  try {
    return (BigInt(raw) & MANAGE_SERVER) !== 0n;
  } catch {
    return false;
  }
}

function subcommandOf(
  data: InteractionData | undefined,
): { name: string; options: InteractionOption[] } | null {
  const first = data?.options?.[0];
  if (!first || typeof first.name !== "string") return null;
  return { name: first.name, options: first.options ?? [] };
}

function stringOption(options: InteractionOption[], name: string): string | undefined {
  const found = options.find((option) => option.name === name);
  if (!found || found.value === undefined || found.value === null) return undefined;
  return String(found.value);
}

function integerOption(options: InteractionOption[], name: string): number | undefined {
  const found = options.find((option) => option.name === name);
  return typeof found?.value === "number" && Number.isInteger(found.value)
    ? found.value
    : undefined;
}

function booleanOption(options: InteractionOption[], name: string): boolean | undefined {
  const found = options.find((option) => option.name === name);
  return typeof found?.value === "boolean" ? found.value : undefined;
}

function displayNameFromSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export interface ManualEntryInput {
  projectId: string;
  version: string;
  summary: string;
  title?: string;
  url?: string;
  notes?: string;
  major?: boolean;
  date?: string;
}

/** Builds the same Entry shape the release webhook produces, from command options. */
export function buildManualEntry(input: ManualEntryInput): Entry {
  const version = normalizeVersion(input.version);
  const title = truncate(input.title?.trim() || `Version ${version}`, LIMITS.title);
  const parsed = parseReleaseBody(input.notes ?? "");
  const summary = truncate(input.summary.trim(), LIMITS.summary);
  const entry: Entry = {
    schemaVersion: 1,
    project: input.projectId,
    version,
    title,
    summary: summary || parsed.summary || title,
    date: input.date ?? new Date().toISOString(),
    major: input.major === true,
    sections: parsed.sections,
  };
  if (input.url) entry.url = input.url;
  return entry;
}

/** Handles one `/changelog` command or autocomplete interaction. */
export async function handleCommandInteraction(
  interaction: Interaction,
  env: CommandEnv,
  ctx: ExecutionContext,
): Promise<unknown> {
  if (interaction.type === INTERACTION_APPLICATION_COMMAND_AUTOCOMPLETE) {
    return autocomplete(interaction.data, env);
  }
  if (interaction.type !== INTERACTION_APPLICATION_COMMAND || interaction.data?.name !== "changelog") {
    return ephemeral("Unknown command.");
  }
  if (!canManageServer(interaction)) {
    logEvent("warn", "interaction.rejected", {
      reason: "permission",
      command: "changelog",
      user_id: interaction.member?.user?.id ?? null,
    });
    return ephemeral("You need the Manage Server permission to use this command.");
  }

  const sub = subcommandOf(interaction.data);
  if (!sub) return ephemeral("Pick a subcommand: post, preview, list, link or ping-role.");

  switch (sub.name) {
    case "post":
      return handlePost(interaction, sub.options, env, ctx, false);
    case "preview":
      return handlePost(interaction, sub.options, env, ctx, true);
    case "list":
      return handleList(interaction, sub.options, env);
    case "link":
      return handleLink(interaction, sub.options, env, ctx);
    case "ping-role":
      return handlePingRole(interaction, sub.options, env);
    default:
      return ephemeral(`Unknown subcommand: ${sub.name}.`);
  }
}

async function autocomplete(data: InteractionData | undefined, env: CommandEnv) {
  const sub = subcommandOf(data);
  const focused = sub?.options.find((option) => option.focused === true);
  if (!sub || !focused || focused.name !== "project") {
    return { type: AUTOCOMPLETE_RESULT, data: { choices: [] } };
  }
  const query = String(focused.value ?? "").toLowerCase();
  const projects = await listProjects(env.DB);
  const choices = projects
    .filter(
      (project) =>
        project.id.includes(query) || project.displayName.toLowerCase().includes(query),
    )
    .slice(0, 25)
    .map((project) => ({ name: `${project.displayName} (${project.id})`, value: project.id }));
  return { type: AUTOCOMPLETE_RESULT, data: { choices } };
}

function logFailure(
  project: Project,
  entryKey: string,
  sent: DiscordFailure,
  error: string,
  degradedReason: string | null,
): void {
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
}

function degradedFor(sent: DiscordFailure): string | null {
  if (sent.kind === "not_found") return "404 unknown channel";
  if (sent.kind === "forbidden") return "403 missing access";
  return null;
}

async function handlePost(
  interaction: Interaction,
  options: InteractionOption[],
  env: CommandEnv,
  ctx: ExecutionContext,
  preview: boolean,
): Promise<unknown> {
  const projectId = stringOption(options, "project")?.trim();
  const versionRaw = stringOption(options, "version");
  const summaryRaw = stringOption(options, "summary");
  const titleRaw = stringOption(options, "title");
  const urlRaw = stringOption(options, "url")?.trim();
  const notes = stringOption(options, "notes");
  const major = booleanOption(options, "major") === true;

  if (!projectId) return ephemeral("Missing project.");
  if (!versionRaw) return ephemeral("Missing version.");
  if (!summaryRaw || summaryRaw.trim().length === 0) return ephemeral("Missing summary.");

  const version = normalizeVersion(versionRaw);
  if (!VERSION_PATTERN.test(version) || version.length > 32) {
    return ephemeral("Version must look like 0.9.4 (letters, digits, . + _ -, 32 chars or fewer).");
  }
  if (notes && notes.length > 1500) return ephemeral("notes must be 1500 characters or fewer.");
  if (urlRaw && !isHttpsUrl(urlRaw)) {
    return ephemeral("url must start with https:// and be 512 characters or fewer.");
  }

  const project = await getProject(env.DB, projectId);
  if (!project) return ephemeral(`Unknown project: ${projectId}. Use /changelog link first.`);

  const entry = buildManualEntry({
    projectId: project.id,
    version,
    summary: summaryRaw,
    title: titleRaw,
    url: urlRaw || undefined,
    notes,
    major,
  });

  if (preview) {
    const rendered = buildMessage(entry, project);
    return {
      type: CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: EPHEMERAL,
        embeds: rendered.payload.embeds,
        // The embed is exact; the role mention is shown but not allowed to ping.
        allowed_mentions: { parse: [] },
        ...(rendered.payload.content ? { content: rendered.payload.content } : {}),
      },
    };
  }

  ctx.waitUntil(runPost(interaction, project, entry, env));
  return { type: DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: EPHEMERAL } };
}

async function runPost(
  interaction: Interaction,
  project: StoredProject,
  entry: Entry,
  env: CommandEnv,
): Promise<void> {
  const entryKey = `manual:${entry.version}`;
  const started = Date.now();
  const reply = (content: string) =>
    editOriginalResponse(interaction.application_id, interaction.token, {
      content,
      allowed_mentions: { parse: [] },
    });

  try {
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
      await reply(
        `v${entry.version} was already posted for ${project.displayName}. Delete its row in D1 to post it again.`,
      );
      return;
    }
    if (claim.outcome === "busy") {
      logEvent("info", "post.deduped", {
        project: project.id,
        entry_key: entryKey,
        state: "claimed",
      });
      await reply(`v${entry.version} is already being posted for ${project.displayName}.`);
      return;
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
      const jump = interaction.guild_id
        ? `https://discord.com/channels/${interaction.guild_id}/${project.channelId}/${sent.messageId}`
        : null;
      await reply(
        `Posted ${project.displayName} v${entry.version} to <#${project.channelId}>.${jump ? ` [View message](${jump})` : ""}`,
      );
      return;
    }

    const error = sent.status === null ? sent.message : `${sent.status} ${sent.message}`;
    const degradedReason = degradedFor(sent);
    await markFailed(env.DB, { projectId: project.id, entryKey, error, degradedReason });
    logFailure(project, entryKey, sent, error, degradedReason);
    await reply(
      `Could not post v${entry.version}: ${error}.${degradedReason ? ` ${project.displayName} is marked degraded; fix it with /changelog link.` : ""}`,
    );
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    logEvent("error", "post.failed", { project: project.id, entry_key: entryKey, error: message });
    await reply(`Could not post v${entry.version}: ${message}`);
  }
}

async function handleList(
  interaction: Interaction,
  options: InteractionOption[],
  env: CommandEnv,
): Promise<unknown> {
  const projectId = stringOption(options, "project")?.trim();
  const rawCount = integerOption(options, "count") ?? 3;
  const count = Math.min(10, Math.max(1, rawCount));

  if (projectId) {
    const project = await getProject(env.DB, projectId);
    if (!project) return ephemeral(`Unknown project: ${projectId}.`);
  }

  const posts = await listRecentPosts(env.DB, { projectId: projectId || null, count });
  const lines: string[] = [];
  if (posts.length === 0) {
    lines.push(projectId ? `No changelog posts yet for ${projectId}.` : "No changelog posts yet.");
  }
  for (const post of posts) {
    const date = post.postedAt ? post.postedAt.slice(0, 10) : "";
    const jump =
      interaction.guild_id && post.messageId
        ? `https://discord.com/channels/${interaction.guild_id}/${post.channelId}/${post.messageId}`
        : null;
    const title = jump ? `[${post.title}](${jump})` : post.title;
    lines.push(
      `• **${post.projectName} v${post.version}** — ${title}${date ? ` — ${date}` : ""}`,
    );
  }

  const degraded = (await listProjects(env.DB)).filter(
    (project) => project.degradedReason && (!projectId || project.id === projectId),
  );
  for (const project of degraded) {
    lines.push(
      `Note: ${project.displayName} is degraded (${project.degradedReason}). Fix it with /changelog link.`,
    );
  }

  return ephemeral(truncate(lines.join("\n"), 1900));
}

async function handlePingRole(
  interaction: Interaction,
  options: InteractionOption[],
  env: CommandEnv,
): Promise<unknown> {
  const projectId = stringOption(options, "project")?.trim();
  if (!projectId) return ephemeral("Missing project.");
  const roleId = stringOption(options, "role");
  if (roleId !== undefined && !SNOWFLAKE_PATTERN.test(roleId)) {
    return ephemeral("role must be a role id (17–20 digits).");
  }

  const project = await getProject(env.DB, projectId);
  if (!project) return ephemeral(`Unknown project: ${projectId}. Use /changelog link first.`);

  await setPingRole(env.DB, projectId, roleId ?? null);
  return ephemeral(
    roleId
      ? `${project.displayName} will ping <@&${roleId}> on major releases only.`
      : `Role ping cleared for ${project.displayName}.`,
  );
}

async function handleLink(
  interaction: Interaction,
  options: InteractionOption[],
  env: CommandEnv,
  ctx: ExecutionContext,
): Promise<unknown> {
  const projectId = stringOption(options, "project")?.trim() ?? "";
  const channelId = stringOption(options, "channel")?.trim() ?? "";
  const colorRaw = stringOption(options, "color");
  const iconRaw = stringOption(options, "icon");
  const repoRaw = stringOption(options, "repo")?.trim();

  if (!SLUG_PATTERN.test(projectId) || projectId.length > 32) {
    return ephemeral("project must be a lowercase slug like signal-drift (32 chars or fewer).");
  }
  if (!SNOWFLAKE_PATTERN.test(channelId)) {
    return ephemeral("channel must be a channel id (17–20 digits).");
  }

  let color: number | null = null;
  if (colorRaw !== undefined) {
    const match = HEX_COLOR_PATTERN.exec(colorRaw.trim());
    if (!match) return ephemeral("color must be a hex colour like #3399FF.");
    color = parseInt(match[1], 16);
  }

  if (iconRaw !== undefined && !isHttpsUrl(iconRaw.trim())) {
    return ephemeral("icon must start with https:// and be 512 characters or fewer.");
  }

  const repo = repoRaw && repoRaw.length > 0 ? repoRaw : null;
  if (repo !== null && !REPO_PATTERN.test(repo)) {
    return ephemeral("repo must be owner/name.");
  }
  if (repo) {
    const conflict = await findProjectByRepo(env.DB, repo);
    if (conflict && conflict.id !== projectId) {
      return ephemeral(`Repo ${repo} is already linked to project ${conflict.id}.`);
    }
  }

  const existing = await getProject(env.DB, projectId);
  const displayName = existing?.displayName ?? displayNameFromSlug(projectId);
  const finalRepo = repo !== null ? repo : (existing?.repo ?? null);
  const finalSource = finalRepo ? "github_releases" : "manual";
  const finalColor = color ?? (existing ? Number(existing.color) : DEFAULT_COLOR);
  const finalIcon = iconRaw !== undefined ? iconRaw.trim() : (existing?.iconUrl ?? null);

  ctx.waitUntil(
    runLink(
      interaction,
      {
        id: projectId,
        displayName,
        repo: finalRepo,
        source: finalSource,
        channelId,
        color: finalColor,
        iconUrl: finalIcon,
      },
      env,
    ),
  );
  return { type: DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: EPHEMERAL } };
}

async function runLink(
  interaction: Interaction,
  input: {
    id: string;
    displayName: string;
    repo: string | null;
    source: "github_releases" | "manual";
    channelId: string;
    color: number;
    iconUrl: string | null;
  },
  env: CommandEnv,
): Promise<void> {
  const reply = (content: string) =>
    editOriginalResponse(interaction.application_id, interaction.token, {
      content,
      allowed_mentions: { parse: [] },
    });

  try {
    await linkProject(env.DB, input);

    // One-line sample embed proves the bot can post to this channel.
    const sample: MessagePayload = {
      allowed_mentions: { parse: [] },
      embeds: [
        {
          author: {
            name: input.displayName,
            ...(input.iconUrl ? { icon_url: input.iconUrl } : {}),
          },
          title: "Changelog linked",
          description: "If you can read this, the bot can post changelog updates to this channel.",
          color: input.color,
          fields: [],
          footer: { text: "Trench 9 Studios · changelog" },
          timestamp: new Date().toISOString(),
        },
      ],
    };

    const sent = await postMessage(input.channelId, sample, { token: env.DISCORD_TOKEN });
    if (sent.ok) {
      await reply(
        `Linked ${input.displayName} (${input.id}) to <#${input.channelId}>. The sample message is in the channel.`,
      );
      return;
    }

    const error = sent.status === null ? sent.message : `${sent.status} ${sent.message}`;
    const degradedReason = degradedFor(sent);
    if (degradedReason) {
      await setDegradedReason(env.DB, input.id, degradedReason);
      logEvent("error", "project.degraded", {
        project: input.id,
        channel_id: input.channelId,
        reason: degradedReason,
      });
    }
    await reply(
      `Saved the mapping, but the sample post failed: ${error}.${degradedReason ? ` ${input.displayName} is marked degraded.` : ""}`,
    );
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    logEvent("error", "post.failed", { project: input.id, error: message });
    await reply(`Could not link ${input.id}: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Guild-scoped registration
// ---------------------------------------------------------------------------

export interface CommandOptionDefinition {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  autocomplete?: boolean;
  max_length?: number;
  min_value?: number;
  max_value?: number;
  options?: CommandOptionDefinition[];
}

export interface CommandDefinition {
  name: string;
  description: string;
  type: number;
  options?: CommandOptionDefinition[];
}

const PROJECT_CHOICE: CommandOptionDefinition = {
  type: 3,
  name: "project",
  description: "Project slug",
  required: true,
  autocomplete: true,
};

const POST_OPTIONS: CommandOptionDefinition[] = [
  { ...PROJECT_CHOICE, max_length: 32 },
  { type: 3, name: "version", description: "Version, e.g. 0.9.5", required: true, max_length: 32 },
  {
    type: 3,
    name: "summary",
    description: "One or two sentences for the embed description",
    required: true,
    max_length: 280,
  },
  { type: 3, name: "title", description: "Headline (default: Version version)", max_length: 100 },
  { type: 3, name: "url", description: "Link to the full notes (https://)", max_length: 512 },
  {
    type: 3,
    name: "notes",
    description: "Bullets under ### Added / Changed / Fixed / Removed",
    max_length: 1500,
  },
  { type: 5, name: "major", description: "Ping the project's role (major release)" },
];

/** The whole `/changelog` command: one guild-scoped command with five subcommands. */
export const CHANGELOG_COMMAND: CommandDefinition = {
  name: "changelog",
  description: "Post and manage project changelogs",
  type: 1, // CHAT_INPUT
  options: [
    {
      type: 1,
      name: "post",
      description: "Post a changelog entry now",
      options: POST_OPTIONS,
    },
    {
      type: 1,
      name: "preview",
      description: "Show the embed without posting",
      options: POST_OPTIONS,
    },
    {
      type: 1,
      name: "list",
      description: "Show recent posted entries",
      options: [
        {
          type: 3,
          name: "project",
          description: "Project slug",
          autocomplete: true,
          max_length: 32,
        },
        {
          type: 4,
          name: "count",
          description: "How many entries (1-10, default 3)",
          min_value: 1,
          max_value: 10,
        },
      ],
    },
    {
      type: 1,
      name: "link",
      description: "Link a project to a channel",
      options: [
        { ...PROJECT_CHOICE, max_length: 32 },
        { type: 7, name: "channel", description: "Channel to post to", required: true },
        { type: 3, name: "color", description: "Embed colour, #RRGGBB" },
        { type: 3, name: "icon", description: "Project icon URL (https://)" },
        { type: 3, name: "repo", description: "GitHub repo, owner/name" },
      ],
    },
    {
      type: 1,
      name: "ping-role",
      description: "Set the role pinged on major releases",
      options: [
        { ...PROJECT_CHOICE },
        { type: 8, name: "role", description: "Role to ping (omit to clear)" },
      ],
    },
  ],
};

export interface RegisterOptions {
  applicationId: string;
  guildId: string;
  token: string;
  fetch?: typeof fetch;
  apiBase?: string;
  userAgent?: string;
}

export type RegisterResult =
  | { ok: true; count: number; names: string[] }
  | { ok: false; status: number | null; message: string };

/** PUT the command definitions to the guild: they appear in that server at once. */
export async function registerCommands(options: RegisterOptions): Promise<RegisterResult> {
  const doFetch = options.fetch ?? fetch;
  const url = `${options.apiBase ?? API_BASE}/applications/${options.applicationId}/guilds/${options.guildId}/commands`;

  let response: Response;
  try {
    response = await doFetch(url, {
      method: "PUT",
      headers: {
        authorization: `Bot ${options.token}`,
        "content-type": "application/json",
        "user-agent": options.userAgent ?? USER_AGENT,
      },
      body: JSON.stringify([CHANGELOG_COMMAND]),
    });
  } catch (error) {
    return {
      ok: false,
      status: null,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // handled below
  }

  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "message" in body
        ? String((body as { message: unknown }).message)
        : `HTTP ${response.status}`;
    return { ok: false, status: response.status, message };
  }

  const list = Array.isArray(body) ? body : [];
  const names = list
    .map((entry) =>
      typeof entry === "object" && entry !== null && "name" in entry
        ? String((entry as { name: unknown }).name)
        : "",
    )
    .filter((name) => name.length > 0);
  return { ok: true, count: list.length, names };
}
