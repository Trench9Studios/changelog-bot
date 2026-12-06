/**
 * Discord's front door.
 *
 * Every interaction arrives as an HTTP POST signed with the application's
 * Ed25519 key pair. If the signature does not verify against the public key,
 * the request did not come from Discord and is answered 401 without touching
 * the body — Discord's own validation of the endpoint URL depends on this.
 *
 * The signature covers `X-Signature-Timestamp + raw body`, so the body must be
 * read as bytes exactly once and never re-serialised before checking.
 */
import { verifyKey } from "discord-interactions";

/** 64-byte signature, hex encoded. */
const SIGNATURE = /^[0-9a-f]{128}$/i;
/** 32-byte Ed25519 public key, hex encoded. */
const PUBLIC_KEY = /^[0-9a-f]{64}$/;

export async function isFromDiscord(
  request: Request,
  rawBody: string,
  publicKeyHex: string,
): Promise<boolean> {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");

  if (!signature || !timestamp) return false;
  if (!SIGNATURE.test(signature)) return false;
  if (!PUBLIC_KEY.test(publicKeyHex)) return false;

  try {
    return await verifyKey(rawBody, signature, timestamp, publicKeyHex);
  } catch {
    // A malformed key or signature is a failed verification, not a crash.
    return false;
  }
}
