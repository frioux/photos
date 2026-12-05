import { fail, library, readText, type Env } from "./http";

const MAX_BODY = 64 * 1024;

// X-Dropbox-Signature is the hex HMAC-SHA256 of the raw body, keyed with the app secret. `verify` compares in
// constant time.
async function validSignature(secret: string, body: string, signature: string | null): Promise<boolean> {
  if (!signature || !/^(?:[0-9a-f]{2})+$/i.test(signature)) return false;
  const bytes = Uint8Array.from(signature.match(/../g)!, (h) => parseInt(h, 16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(body));
}

// Dropbox's change notifications. They only say that the account changed, so each one is just a request to sync.
export async function dropboxWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") {
    // Verification: echo the challenge as plain text, with nosniff so it cannot be read as HTML.
    const challenge = new URL(request.url).searchParams.get("challenge");
    if (!challenge || challenge.length > 1024) throw fail(400, "challenge required");
    return new Response(challenge, { headers: { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff" } });
  }
  if (request.method !== "POST") throw fail(405, "method not allowed");
  if (!env.DROPBOX_APP_SECRET) throw fail(501, "Dropbox is not configured");
  const body = await readText(request, MAX_BODY);
  if (!(await validSignature(env.DROPBOX_APP_SECRET, body, request.headers.get("X-Dropbox-Signature")))) {
    throw fail(403, "bad signature");
  }
  await library(env).requestSync();
  return new Response("ok");
}
