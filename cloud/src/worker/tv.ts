import type { User } from "../shared/types";
import { requireCookieUser, requireDevice, requireDeviceOrUser } from "./auth";
import { TV_PAIRING_TTL } from "./directory";
import { caller } from "./limit";
import { directory, fail, json, library, newToken, oneLine, readText, sha256Hex, JSON_LIMIT, type Env } from "./http";

// The pairing code a person types: no 0, O, 1, I or L. 32 letters, which divides 256, so a random byte's low five bits are
// uniform and need no rejection.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const POLL_SECONDS = 3;
const NAME_MAX = 40;

function newUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => CODE_ALPHABET[b & 31]).join("");
}

// What a person typed ("abcd efgh", "ABCD-EFGH") as the stored code, or null when it cannot be one.
function normalizeCode(typed: string): string | null {
  const code = typed.replace(/[\s-]/g, "").toUpperCase();
  return code.length === 8 && [...code].every((c) => CODE_ALPHABET.includes(c)) ? code : null;
}

const shown = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

// An object body; an empty one is {}.
async function optionalBody(request: Request): Promise<Record<string, unknown>> {
  const text = (await readText(request, JSON_LIMIT)).trim();
  if (!text) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw fail(400, "invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "expected a JSON object");
  return body as Record<string, unknown>;
}

// ---- called by the TV, with no sign-in ----
export async function tvPair(request: Request, env: Env): Promise<Response> {
  const body = await optionalBody(request);
  const name = (typeof body.name === "string" ? oneLine(body.name) : "").slice(0, NAME_MAX).trim() || "TV";
  const deviceCode = newToken();
  const hash = await sha256Hex(deviceCode);
  const who = caller(request);
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = newUserCode();
    const result = await directory(env).tvPair(hash, code, name, who);
    if (result === "full") throw fail(429, "too many TVs are waiting to be paired; try again in a few minutes");
    if (result === "taken") continue;
    return json({
      deviceCode,
      userCode: shown(code),
      verifyUrl: `${env.ORIGIN}/tv`,
      verifyUrlComplete: `${env.ORIGIN}/tv?code=${shown(code)}`,
      expiresIn: TV_PAIRING_TTL,
      interval: POLL_SECONDS,
    });
  }
  throw fail(500, "could not make a pairing code");
}

export async function tvToken(request: Request, env: Env): Promise<Response> {
  const { deviceCode } = await optionalBody(request);
  if (typeof deviceCode !== "string" || deviceCode.length > 200) throw fail(410, "unknown or expired code");
  const token = newToken();
  const result = await directory(env).tvClaim(await sha256Hex(deviceCode), await sha256Hex(token));
  if (result === "gone") throw fail(410, "unknown, expired or denied code");
  if (result === "pending") return json({ status: "pending" });
  return json({ status: "approved", token, device: result });
}

// ---- the phone page: cookie only ----
function pairingCode(typed: string): string {
  const code = normalizeCode(typed);
  if (!code) throw fail(404, "no TV is waiting under that code");
  return code;
}

export async function tvPairingGet(request: Request, env: Env, [typed]: string[]): Promise<Response> {
  await requireCookieUser(request, env);
  const pairing = await directory(env).tvPairing(pairingCode(typed));
  if (!pairing) throw fail(404, "no TV is waiting under that code");
  return json({ name: pairing.name, userCode: shown(pairing.userCode) });
}

export async function tvApprove(request: Request, env: Env, [typed]: string[]): Promise<Response> {
  const user = await requireCookieUser(request, env);
  const result = await directory(env).tvApprove(pairingCode(typed), user.id);
  if (result === "not found") throw fail(404, "no TV is waiting under that code");
  if (result === "taken") throw fail(409, "someone else has approved this TV");
  return json({ ok: true });
}

export async function tvDeny(request: Request, env: Env, [typed]: string[]): Promise<Response> {
  await requireCookieUser(request, env);
  await directory(env).tvDeny(pairingCode(typed));
  return json({ ok: true });
}

export async function tvDevices(request: Request, env: Env): Promise<Response> {
  const user: User = await requireCookieUser(request, env);
  return json({ devices: await directory(env).tvDevices(user) });
}

export async function tvDeviceDelete(request: Request, env: Env, [id]: string[]): Promise<Response> {
  const user = await requireCookieUser(request, env);
  if (!(await directory(env).tvDeleteDevice(id, user))) throw fail(404, "TV not found");
  return json({ ok: true });
}

// ---- a TV or a signed-in user ----
export async function tvSources(request: Request, env: Env): Promise<Response> {
  await requireDeviceOrUser(request, env);
  return json({ sources: await library(env).tvSources(new URL(request.url).searchParams.get("parent")) });
}

export async function tvSourcePhotos(request: Request, env: Env, [source]: string[]): Promise<Response> {
  await requireDeviceOrUser(request, env);
  return json(await library(env).tvPhotos(source, new URL(request.url).searchParams.get("cursor") || null));
}

export async function tvPhoto(request: Request, env: Env, [id]: string[]): Promise<Response> {
  await requireDeviceOrUser(request, env);
  const photo = await library(env).photo(Number(id));
  if (!photo) throw fail(404, "photo not found");
  return json(photo);
}

// ---- a TV only ----
export async function tvMe(request: Request, env: Env): Promise<Response> {
  const device = await requireDevice(request, env);
  return json({ device: { id: device.id, name: device.name }, userName: device.userName, now: Date.now() });
}

export async function tvState(request: Request, env: Env): Promise<Response> {
  const device = await requireDevice(request, env);
  const body = await optionalBody(request);
  const { sourceId, sourceName, seed, intervalSec } = body;
  const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length >= 1 && v.length <= max;
  if (!text(sourceId, 300)) throw fail(400, "sourceId must be 1 to 300 characters");
  if (!text(sourceName, 200)) throw fail(400, "sourceName must be 1 to 200 characters");
  if (!text(seed, 64)) throw fail(400, "seed must be 1 to 64 characters");
  if (typeof intervalSec !== "number" || !Number.isInteger(intervalSec) || intervalSec < 5 || intervalSec > 3600) {
    throw fail(400, "intervalSec must be a whole number from 5 to 3600");
  }
  await directory(env).tvSetState(device.id, { sourceId, sourceName, seed, intervalSec });
  return json({ ok: true });
}
