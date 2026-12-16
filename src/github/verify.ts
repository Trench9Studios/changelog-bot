/**
 * GitHub's front door.
 *
 * Every delivery carries `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256
 * over the raw request body. `GITHUB_WEBHOOK_SECRETS` holds one secret per
 * repo, comma-separated, so two secrets can be valid while one rotates.
 * Every candidate is compared in constant time; a bad or missing signature is
 * answered 401 and nothing else happens.
 */

function toHex(buffer: ArrayBuffer): string {
  let out = "";
  for (const byte of new Uint8Array(buffer)) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** Compares two strings without stopping at the first different character. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
}

/** `"a, b"` -> `["a", "b"]`; blank entries are ignored. */
export function parseSecrets(csv: string | null | undefined): string[] {
  return (csv ?? "")
    .split(",")
    .map((secret) => secret.trim())
    .filter((secret) => secret.length > 0);
}

export async function isFromGitHub(
  request: Request,
  rawBody: string,
  secretsCsv: string,
): Promise<boolean> {
  const header = request.headers.get("x-hub-signature-256");
  if (!header) return false;

  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!match) return false;
  const provided = match[1].toLowerCase();

  const secrets = parseSecrets(secretsCsv);
  if (secrets.length === 0) return false;

  let ok = false;
  for (const secret of secrets) {
    // Check every secret, so timing does not reveal which one matched.
    if (constantTimeEqual(await hmacHex(secret, rawBody), provided)) ok = true;
  }
  return ok;
}
