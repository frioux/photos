import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Library } from "../src/worker/library";
import { SOURCE_ID } from "../src/worker/runner-source-id";
import type { Status } from "../src/shared/types";
import worker from "../src/worker/index";
import { alarmAt, call, connect, inLibrary, libraryStub, ORIGIN, reset, signIn, workerEnv } from "./helpers";
import { bearer, ok, err, runnerFetch, seed } from "./runner-helpers";

const OLD = "a".repeat(64);
const answer = () => inLibrary((l) => (l as unknown as { wakeAnswer(): { wake: boolean; reason: string } }).wakeAnswer());
const report = (more: Record<string, unknown> = {}) => ok("Report", { kinds: [], ...more });
// The runner is taken for gone: its report is old.
const stale = () => inLibrary((l) => void (l as unknown as { sql: SqlStorage }).sql.exec("UPDATE runner_report SET reported_at = ?", Date.now() - 120_000));
let viewer = "";
const status = async () => {
  const cookie = viewer || (viewer = (await signIn("Vi", "viewer")).cookie);
  return ((await (await call("GET", "/api/status", undefined, cookie)).json()) as Status).runner;
};

beforeEach(async () => {
  viewer = "";
  await reset();
});

describe("GET /runner/source", () => {
  it("is for the runner's token only", async () => {
    const { cookie } = await signIn("Ed", "owner");
    for (const headers of [{}, { Authorization: "Bearer wrong" }, { Cookie: cookie }] as Record<string, string>[]) {
      const res = await worker.fetch(new Request(`${ORIGIN}/runner/source`, { headers }), workerEnv);
      expect(res.status, JSON.stringify(headers)).toBe(401);
    }
    expect((await runnerFetch("/runner/source")).status).toBe(200);
  });

  it("serves a gzip whose SHA-256 is the source id in the header", async () => {
    const res = await runnerFetch("/runner/source");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Source-Id")).toBe(SOURCE_ID);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
    expect(Number(res.headers.get("Content-Length"))).toBe(bytes.length);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    expect([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(SOURCE_ID);
    // A tar of the runner's source, less tests and testdata.
    const tar = new Uint8Array(await new Response(new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    const names: string[] = [];
    for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
      const name = new TextDecoder().decode(tar.subarray(at, at + 100)).replace(/\0.*$/, "");
      const size = parseInt(new TextDecoder().decode(tar.subarray(at + 124, at + 135)), 8);
      names.push(name);
      at += 512 + Math.ceil(size / 512) * 512;
    }
    expect(names).toContain("go.mod");
    expect(names).toContain("service/linux-setup.sh");
    expect(names.filter((n) => n.endsWith("_test.go") || n.includes("testdata"))).toEqual([]);
  });
});

describe("what the runner reports", () => {
  it("answers Claim and Report with the wanted source", async () => {
    expect((await ok("Claim", { kinds: ["faces"] })).source).toBe(SOURCE_ID);
    expect((await report()).source).toBe(SOURCE_ID);
  });

  it("is stored: the source it was built from and whether it updates itself", async () => {
    expect(await status()).toMatchObject({ source: null, wantedSource: SOURCE_ID, selfUpdate: false, updateFailed: null });
    await report({ source: OLD, self_update: true });
    expect(await status()).toMatchObject({ source: OLD, selfUpdate: true });
    await report({ source: OLD });
    expect(await status()).toMatchObject({ source: OLD, selfUpdate: false });
    await report({}); // a runner that does not know its source
    expect(await status()).toMatchObject({ source: null, selfUpdate: false });
  });

  it("refuses a source that is not an id, and a self_update without one is not stored", async () => {
    await err("Report", { kinds: [], source: "latest" }, "invalid");
    await err("Report", { kinds: [], source: 5 }, "invalid");
    await err("Report", { kinds: [], update_failed: { source: "x", error: "e" } }, "invalid");
    await report({ self_update: true });
    expect(await status()).toMatchObject({ source: null, selfUpdate: false });
  });

  it("keeps a failed update, its error cut short, until the next failure", async () => {
    await report({ source: OLD, self_update: true, update_failed: { source: SOURCE_ID, error: "x".repeat(2000) } });
    const failed = (await status()).updateFailed!;
    expect(failed.source).toBe(SOURCE_ID);
    expect(failed.error).toHaveLength(300);
    expect(failed.at).toBeGreaterThan(Date.now() - 10_000);
    await report({ source: OLD, self_update: true }); // a later report without it leaves it
    expect((await status()).updateFailed?.source).toBe(SOURCE_ID);
    await report({ source: OLD, self_update: true, update_failed: { source: OLD, error: "boom" } });
    expect((await status()).updateFailed).toMatchObject({ source: OLD, error: "boom" });
  });
});

describe("waking for an update", () => {
  it("wants the machine when an absent runner that updates itself is on another source", async () => {
    await report({ source: OLD, self_update: true });
    expect((await answer()).wake).toBe(false); // it is there
    await stale();
    expect(await answer()).toEqual({ wake: true, reason: "the runner is out of date" });
  });

  it("does not, once the runner is on the wanted source", async () => {
    await report({ source: SOURCE_ID, self_update: true });
    await stale();
    expect((await answer()).wake).toBe(false);
  });

  it("does not for a runner that does not update itself, or never reported a source", async () => {
    await report({ source: OLD });
    await stale();
    expect((await answer()).wake).toBe(false);
    await report({ self_update: true });
    await stale();
    expect(await answer()).toEqual({ wake: false, reason: "nothing for the runner to do" });
  });

  it("does not for a source that failed already, but does for the next deploy's", async () => {
    await report({ source: OLD, self_update: true, update_failed: { source: SOURCE_ID, error: "no go" } });
    await stale();
    expect((await answer()).wake).toBe(false);
    expect(await runInDurableObject(libraryStub(), (l: Library) => (l as unknown as { outOfDate(): boolean }).outOfDate())).toBe(false);
    // The Worker is deployed again: its id is not the one that failed.
    await inLibrary((l) => (l as unknown as { setState(k: string, v: string): void }).setState("runner_update_failed", JSON.stringify({ source: OLD.replace(/a/g, "b"), error: "e", at: 1 })));
    expect((await answer()).wake).toBe(true);
  });

  it("is on the status screen, and the work reason comes first", async () => {
    await seed("a");
    await report({ source: OLD, self_update: true });
    await stale();
    expect((await answer()).reason).toBe("photos wait for their faces");
  });
});

describe("telling the Pi and the runner", () => {
  it("arms the alarm to look again when a Pi is connected, with nothing else to do", async () => {
    await report({ source: OLD, self_update: true });
    await stale();
    const w = await connect("/wake", { Authorization: "Bearer test-wake-token" });
    expect(JSON.parse((await w.next(1))!)).toEqual({ wake: true, reason: "the runner is out of date" });
    for (let i = 0; i < 50 && (await alarmAt()) === null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await alarmAt()).toBeGreaterThan(Date.now());
    w.ws.close();
  });

  it("arms it after a deploy: the first checkBuild of an object that is not replaced", async () => {
    await report({ source: OLD, self_update: true });
    await stale();
    const w = await connect("/wake", { Authorization: "Bearer test-wake-token" });
    await w.next(1);
    await inLibrary(async (_l, ctx) => void (await ctx.storage.deleteAlarm()));
    await inLibrary((l) => l.checkBuild("1000"));
    for (let i = 0; i < 50 && (await alarmAt()) === null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await alarmAt()).not.toBeNull();
    w.ws.close();
  });

  it("tells a connected runner on another source which one is wanted, and a current one nothing", async () => {
    const r = await connect("/runner/ws", bearer);
    await report({ source: SOURCE_ID, self_update: true });
    await inLibrary((l) => l.checkBuild("1000"));
    await new Promise((x) => setTimeout(x, 60));
    expect(r.messages).toEqual([]);
    await report({ source: OLD, self_update: true });
    await inLibrary((l) => l.checkBuild("1000"));
    expect(JSON.parse((await r.next(1))!)).toEqual({ source: SOURCE_ID });
    r.ws.close();
  });
});
