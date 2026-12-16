/**
 * Local proof for step 1: that /interactions really checks Discord's Ed25519
 * signature, using a throwaway key pair and `wrangler dev`. No Discord account,
 * token or network call is involved — the requests are made by this script and
 * signed with a key generated in this process.
 *
 *   npm run smoke
 *
 * Generates an Ed25519 key pair, starts wrangler dev with the public half
 * overriding DISCORD_PUBLIC_KEY, then checks:
 *   valid PING                 -> 200 {"type":1}
 *   tampered body              -> 401
 *   valid body, wrong signer   -> 401
 *   missing headers            -> 401
 *   GET                        -> 405
 *   valid, non-PING            -> 200 type 4 (commands not wired up yet)
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Run wrangler's own entry with this node, so it works on Windows without npx.cmd. */
const WRANGLER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../node_modules/wrangler/bin/wrangler.js",
);

const PORT = process.env.SMOKE_PORT ?? "8799";
const BASE = `http://127.0.0.1:${PORT}`;

/**
 * Ed25519 SPKI DER is a fixed 12-byte prefix followed by the raw 32-byte key,
 * which is the 64-character hex string Discord shows as the app's public key.
 */
function makeSigner() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  if (der.length !== 44) throw new Error(`unexpected SPKI length ${der.length}`);
  return {
    publicKeyHex: der.subarray(12).toString("hex"),
    sign(body, timestamp) {
      return sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
    },
  };
}

/** Every result is recorded, so one bad outcome fails the run. */
const checks = [];
function check(name, passed) {
  checks.push([name, passed]);
  console.log(`${passed ? "ok  " : "FAIL"} ${name}`);
}

async function post(body, headers) {
  const response = await fetch(`${BASE}/interactions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  const text = await response.text();
  console.log(`  ${response.status} ${text.slice(0, 90)}`);
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    // 401 and friends are plain text, which is fine
  }
  return { status: response.status, json };
}

async function waitForHealth(timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`wrangler dev did not answer ${BASE}/health`);
}

const keys = makeSigner();
const dev = spawn(
  process.execPath,
  [WRANGLER, "dev", "--port", PORT, "--ip", "127.0.0.1", "--var", `DISCORD_PUBLIC_KEY:${keys.publicKeyHex}`],
  // Detached so the whole wrangler -> workerd tree can be signalled as a group.
  { stdio: ["ignore", "pipe", "pipe"], detached: true },
);

let devLog = "";
dev.stdout.on("data", (chunk) => {
  devLog += String(chunk);
});
dev.stderr.on("data", (chunk) => {
  devLog += String(chunk);
});

/** Stop wrangler and its workerd child, and wait for it, so nothing is orphaned. */
function stopDev() {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(force);
      resolve();
    };
    const force = setTimeout(() => {
      try {
        process.kill(-dev.pid, "SIGKILL");
      } catch {
        // already gone
      }
      resolve();
    }, 3000);
    dev.once("exit", finish);
    try {
      process.kill(-dev.pid, "SIGTERM");
    } catch {
      try {
        dev.kill("SIGTERM");
      } catch {
        finish();
      }
    }
  });
}

try {
  await waitForHealth();
  console.log(`worker up on ${BASE}\nthrowaway public key: ${keys.publicKeyHex}\n`);

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const ping = JSON.stringify({ id: "1", application_id: "1", type: 1 });
  const goodHeaders = {
    "x-signature-ed25519": keys.sign(ping, timestamp),
    "x-signature-timestamp": timestamp,
  };

  console.log("valid PING:");
  const pingResult = await post(ping, goodHeaders);
  check("valid PING is answered with type 1", pingResult.status === 200 && pingResult.json.type === 1);

  console.log("tampered body:");
  const tampered = await post(
    JSON.stringify({ id: "1", application_id: "1", type: 1, extra: "x" }),
    goodHeaders,
  );
  check("a changed body is rejected", tampered.status === 401);

  console.log("signed by a different key:");
  const stranger = await post(ping, {
    "x-signature-ed25519": makeSigner().sign(ping, timestamp),
    "x-signature-timestamp": timestamp,
  });
  check("a stranger's signature is rejected", stranger.status === 401);

  console.log("no signature headers:");
  const unsigned = await post(ping, {});
  check("missing headers are rejected", unsigned.status === 401);

  console.log("wrong method:");
  const getResponse = await fetch(`${BASE}/interactions`);
  console.log(`  ${getResponse.status}`);
  check("GET is 405", getResponse.status === 405);

  console.log("valid, non-PING interaction:");
  const command = JSON.stringify({ id: "2", application_id: "1", type: 2, data: { name: "changelog" } });
  const commandResult = await post(command, {
    "x-signature-ed25519": keys.sign(command, timestamp),
    "x-signature-timestamp": timestamp,
  });
  check(
    "a signed command gets an ephemeral answer",
    commandResult.status === 200 && commandResult.json.type === 4,
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await stopDev();
}

const failed = checks.filter(([, passed]) => !passed);
const ok = checks.length > 0 && failed.length === 0;
if (!ok) {
  console.error(`\n--- wrangler dev output ---\n${devLog.slice(-1500)}`);
  console.error(`${failed.length} of ${checks.length} checks failed`);
} else {
  console.log(`\nall ${checks.length} checks passed`);
}
// exit explicitly: the wrangler child would otherwise hold the event loop open
process.exit(ok ? 0 : 1);
