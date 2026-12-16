/**
 * Step 4: the GitHub webhook signature check (`X-Hub-Signature-256`).
 */
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { isFromGitHub, parseSecrets } from "../src/github/verify.ts";

const SECRET = "s3cret-one";
const OTHER = "s3cret-two";

function sign(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function request(signature?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["x-hub-signature-256"] = signature;
  return new Request("https://worker.example/webhooks/github", { method: "POST", headers });
}

test("a valid sha256 signature over the raw body passes", async () => {
  const body = JSON.stringify({ action: "published", zen: "keep it simple." });
  assert.equal(await isFromGitHub(request(sign(body, SECRET)), body, SECRET), true);
});

test("a changed body, another secret or a malformed header fails", async () => {
  const body = JSON.stringify({ action: "published" });
  const good = sign(body, SECRET);

  assert.equal(await isFromGitHub(request(good), `${body} `, SECRET), false);
  assert.equal(await isFromGitHub(request(sign(body, OTHER)), body, SECRET), false);
  assert.equal(await isFromGitHub(request("sha1=abc"), body, SECRET), false);
  assert.equal(await isFromGitHub(request("sha256=zzzz"), body, SECRET), false);
  assert.equal(await isFromGitHub(request(undefined), body, SECRET), false);
});

test("comma-separated secrets accept any listed secret", async () => {
  const body = JSON.stringify({ action: "published" });
  const csv = `${OTHER}, ${SECRET}`;

  assert.equal(await isFromGitHub(request(sign(body, SECRET)), body, csv), true);
  assert.equal(await isFromGitHub(request(sign(body, OTHER)), body, csv), true);
  assert.equal(await isFromGitHub(request(sign(body, "wrong")), body, csv), false);
});

test("an empty secret list rejects everything", async () => {
  const body = "{}";
  assert.deepEqual(parseSecrets(" , , "), []);
  assert.deepEqual(parseSecrets("a, b,,c"), ["a", "b", "c"]);
  assert.equal(await isFromGitHub(request(sign(body, "")), body, ""), false);
  assert.equal(await isFromGitHub(request(sign(body, SECRET)), body, "   "), false);
});
