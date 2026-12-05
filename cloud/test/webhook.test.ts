import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import { alarmAt, fakeDropbox, link, rateLimited, reset, settle, workerEnv } from "./helpers";

beforeEach(reset);

const URL_ = "https://photos.test/webhook/dropbox";

async function sign(body: string, secret = workerEnv.DROPBOX_APP_SECRET!): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const post = (body: string, signature: string | null) =>
  worker.fetch(new Request(URL_, { method: "POST", body, headers: signature ? { "X-Dropbox-Signature": signature } : {} }), workerEnv);

const BODY = JSON.stringify({ list_folder: { accounts: ["dbid:me"] }, delta: { users: [] } });

describe("webhook verification", () => {
  it("echoes the challenge as plain text with nosniff", async () => {
    const res = await worker.fetch(new Request(`${URL_}?challenge=abc123`), workerEnv);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("abc123");
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("refuses a verification request without a challenge", async () => {
    expect((await worker.fetch(new Request(URL_), workerEnv)).status).toBe(400);
  });
});

// A sync that Dropbox answers with "slow down" is easy to see: one call, then an alarm for later.
const frozen = () => fakeDropbox(rateLimited(300));

describe("webhook notifications", () => {
  it("refuses a missing, malformed or wrong signature, and does not sync", async () => {
    await link();
    const fake = frozen();
    expect((await post(BODY, null)).status).toBe(403);
    expect((await post(BODY, "not-hex")).status).toBe(403);
    expect((await post(BODY, await sign(BODY, "someone-elses-secret"))).status).toBe(403);
    expect((await post(BODY, await sign(BODY + " "))).status).toBe(403);
    await settle();
    expect(fake.calls).toHaveLength(0);
    expect(await alarmAt()).toBeNull();
  });

  it("accepts a good signature and asks the library to sync", async () => {
    await link();
    const fake = frozen();
    expect((await post(BODY, await sign(BODY))).status).toBe(200);
    await settle();
    expect(fake.calls).toEqual([{ route: "list_folder" }]);
  });

  it("lets a sync already pending absorb further notifications", async () => {
    await link();
    const fake = frozen();
    expect((await post(BODY, await sign(BODY))).status).toBe(200);
    await settle();
    const waiting = await alarmAt();
    expect(waiting).toBeGreaterThan(Date.now() + 200_000);
    for (let i = 0; i < 3; i++) expect((await post(BODY, await sign(BODY))).status).toBe(200);
    await settle();
    expect(await alarmAt()).toBe(waiting);
    expect(fake.calls).toHaveLength(1);
  });

  it("does nothing while Dropbox is not linked", async () => {
    const fake = frozen();
    expect((await post(BODY, await sign(BODY))).status).toBe(200);
    await settle();
    expect(fake.calls).toHaveLength(0);
    expect(await alarmAt()).toBeNull();
  });

  it("is also what the cron trigger asks", async () => {
    await link();
    const fake = frozen();
    await worker.scheduled!({ cron: "*/15 * * * *", scheduledTime: Date.now(), type: "scheduled", noRetry() {} } as ScheduledController, workerEnv);
    await settle();
    expect(fake.calls).toHaveLength(1);
  });
});
