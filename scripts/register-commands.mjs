/**
 * Registers the /changelog command in one Discord server (guild-scoped, so it
 * appears at once). Run once after deploying:
 *
 *   DISCORD_TOKEN=... DISCORD_APPLICATION_ID=... DISCORD_GUILD_ID=... npm run register
 *
 * Nothing is written to the repo and the token is never printed.
 */
import { registerCommands } from "../src/commands.ts";

const token = process.env.DISCORD_TOKEN;
const applicationId = process.env.DISCORD_APPLICATION_ID;
const guildId = process.env.DISCORD_GUILD_ID;

if (!token || !applicationId || !guildId) {
  console.error("Set DISCORD_TOKEN, DISCORD_APPLICATION_ID and DISCORD_GUILD_ID first.");
  process.exit(1);
}

const result = await registerCommands({ applicationId, guildId, token });
if (!result.ok) {
  console.error(`Registration failed: ${result.status ?? "network"} ${result.message}`);
  process.exit(1);
}

console.log(`Registered ${result.count} command(s): ${result.names.join(", ")}`);
