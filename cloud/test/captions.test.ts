import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { PhotoDetail, PhotosResponse, Status } from "../src/shared/types";
import {
  BATCH_DISCOUNT, BATCH_MAX, BATCH_MAX_BYTES, CAP_DEFAULT, INPUT_USD_PER_MTOK, MAX_OPEN_BATCHES, MAX_WAIT, OUTPUT_USD_PER_MTOK, POLL_EVERY, parseCaption,
} from "../src/worker/captions";
import type { Env } from "../src/worker/http";
import { Library } from "../src/worker/library";
import { ftsQuery, llm } from "../src/worker/captions";
import { waitAfter } from "../src/worker/work";
import { fakeAnthropic, result, sentImage, USAGE } from "./anthropic-fake";
import type { BatchRequest } from "./anthropic-fake";
import { alarmAt, call, deleted, fakeDropbox, file, fire, J, libraryRows, libraryStub, link, page, reset, settle, signIn, workerEnv } from "./helpers";
import { photoRow, seed } from "./runner-helpers";
import type { Seed } from "./runner-helpers";

let viewer: string | null = null;
beforeEach(async () => {
  await reset();
  viewer = null;
});
const viewerCookie = async () => (viewer ??= (await signIn("Vi", "viewer")).cookie);

const KEY = "sk-ant-test";

// The caption stage is on for this test.
const enable = () => runInDurableObject(libraryStub(), (l: Library) => void ((l as unknown as { env: Env }).env.ANTHROPIC_API_KEY = KEY));

// A photo with its 640 px thumbnail in storage (whose bytes say which photo they are).
async function photo(name: string, o: Seed & { bytes?: Uint8Array } = {}): Promise<number> {
  const id = await seed(name, o);
  await workerEnv.BUCKET.put(`thumbs/id:${name}/sm.jpg`, o.bytes ?? `sm-bytes-of-${name}`, { customMetadata: { version: o.hash ?? `h-${name}` } });
  return id;
}
const photos = async (n: number, prefix = "p") => {
  const ids: number[] = [];
  for (let i = 1; i <= n; i++) ids.push(await photo(`${prefix}${i}`, { path: `/Trips/${prefix}${i}.jpg` }));
  return ids;
};

// One alarm of the Library, then until it is quiet. The caption stage is looked at only when an alarm runs, as in life.
async function tick(): Promise<void> {
  await settle();
  await runInDurableObject(libraryStub(), (l: Library) => l.alarm());
  await settle();
}
const sql = (q: string) => runInDurableObject(libraryStub(), (_l, state) => void state.storage.sql.exec(q));
// Time passes: the first ready photo has waited long enough, and open batches are due to be looked at.
const age = () => sql("UPDATE sync_state SET value = '1' WHERE key = 'caption_first_at'; DELETE FROM sync_state WHERE key IN ('caption_poll_at', 'caption_next_at')");
// Gets the ready photos sent: one alarm to notice them, time passing, one alarm to send.
const send = async () => (await tick(), await age(), await tick());
// The batch ends with these results, and the next alarm reads them.
async function receive(fake: ReturnType<typeof fakeAnthropic>, items?: (r: BatchRequest[]) => ReturnType<typeof result.ok>[]) {
  fake.end(fake.last(), items);
  await age();
  await tick();
}
const status = async () => (await J(await call("GET", "/api/status", undefined, await viewerCookie()))) as Status;
const caps = async () => (await status()).captions;
const row = (id: number) => photoRow(id);

describe("the stage is off without a key", () => {
  it("asks Anthropic nothing, arms nothing and says so", async () => {
    const fake = fakeAnthropic();
    await photos(3);
    await tick();
    await age();
    await tick();
    expect(fake.log).toEqual([]);
    expect(await alarmAt()).toBeNull();
    expect((await caps()).enabled).toBe(false);
    expect((await caps()).counts).toEqual({ pending: 3 });
  });
});

describe("sending a batch", () => {
  it("waits for a full batch or for the first photo to have waited, then sends what is ready", async () => {
    await enable();
    const fake = fakeAnthropic();
    const ids = await photos(3);
    await photo("vid", { kind: "video" });
    await photo("nothumb", { thumb: "pending" });
    await tick();
    expect(fake.created()).toHaveLength(0); // three are not a batch, and the first has not waited
    const first = Number((await libraryRows("SELECT value FROM sync_state WHERE key = 'caption_first_at'"))[0].value);
    expect(await alarmAt()).toBe(first + MAX_WAIT); // the alarm is armed for when it has
    expect((await caps()).queued).toBe(3);

    await age();
    await tick();
    expect(fake.created()).toHaveLength(1);
    const batch = fake.last();
    expect(batch.requests.map((r) => r.custom_id).sort()).toEqual(ids.map(String).sort());
    // Only photos with a thumbnail; never the video or the one still waiting for its thumbnail.
    expect(await libraryRows("SELECT photo_id FROM caption_batch_photos ORDER BY photo_id")).toEqual(ids.map((photo_id) => ({ photo_id })));
    expect(await libraryRows("SELECT batch_id FROM caption_batches")).toEqual([{ batch_id: batch.id }]);
    expect(await caps()).toMatchObject({ queued: 0, inBatch: 3, batches: 1, today: 3 });
    // The next look at it is armed, not looped on.
    expect(await alarmAt()).toBeGreaterThan(Date.now() + POLL_EVERY - 5000);
  });

  it("asks for exactly what the reference says: Haiku 5.5, low effort, a JSON schema, the 640 px image, nothing the model rejects", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [id] = await photos(1);
    await send();
    const [req] = fake.last().requests;
    expect(req.custom_id).toBe(String(id));
    expect(req.params).toMatchObject({
      model: "claude-haiku-5-5",
      output_config: { effort: "low", format: { type: "json_schema", schema: { required: ["caption", "tags"], additionalProperties: false } } },
    });
    expect(req.params.max_tokens).toBeGreaterThanOrEqual(1024);
    for (const banned of ["thinking", "temperature", "top_p", "top_k"]) expect(req.params).not.toHaveProperty(banned);
    // One user turn ending the conversation: no prefill.
    expect(req.params.messages).toHaveLength(1);
    expect(req.params.messages[0].role).toBe("user");
    expect(sentImage(req)).toBe("sm-bytes-of-p1");
    const post = fake.log.find((l) => l.method === "POST")!;
    expect(post.headers.get("authorization")).toBe(`Bearer ${KEY}`); // how the SDK carries the key
    expect(post.headers.get("anthropic-version")).toBeTruthy();
    expect(req.params.system).toMatch(/Never guess or state anyone's name/);
  });

  it(`sends ${BATCH_MAX} at once without waiting and never sends a photo that is in an open batch again`, async () => {
    await enable();
    const fake = fakeAnthropic();
    await photos(BATCH_MAX + 5);
    await tick(); // enough for a batch: no waiting
    expect(fake.created()).toHaveLength(1);
    expect(fake.last().requests).toHaveLength(BATCH_MAX);
    const sent = new Set(fake.last().requests.map((r) => r.custom_id));
    // The other five wait for the first of them to have waited long enough; more photos arriving join them.
    expect((await caps()).queued).toBe(5);
    await photos(3, "late");
    await send();
    await send();
    expect(fake.created()).toHaveLength(2);
    expect(fake.last().requests).toHaveLength(8);
    for (const r of fake.last().requests) expect(sent.has(r.custom_id)).toBe(false);
    // Waking the stage again and again changes nothing while those batches are open.
    for (let i = 0; i < 3; i++) await send();
    expect(fake.created()).toHaveLength(2);
    const ids = fake.created().flatMap((b) => b.requests.map((r) => r.custom_id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps a batch's body bounded by bytes as well as by count", async () => {
    await enable();
    const fake = fakeAnthropic();
    const big = new Uint8Array(4 * 1024 * 1024).fill(7);
    for (let i = 1; i <= 4; i++) await photo(`big${i}`, { bytes: big });
    await send();
    const n = fake.last().requests.length;
    expect(n).toBe(3); // 4 MB is 5.3 MB as base64: the third reaches 12 MB, so the fourth waits
    expect(n * Math.ceil((4 * 1024 * 1024 * 4) / 3)).toBeGreaterThanOrEqual(BATCH_MAX_BYTES);
    expect((await caps()).queued).toBe(1);
  });

  it("holds at most MAX_OPEN_BATCHES batches in flight", async () => {
    await enable();
    const fake = fakeAnthropic();
    // Seeded in one pass (rows in one call, thumbnails together): 1100 round trips each would sit near the 5 s default.
    const n = BATCH_MAX * (MAX_OPEN_BATCHES + 1);
    await runInDurableObject(libraryStub(), (_l, state) => {
      for (let i = 1; i <= n; i++) {
        state.storage.sql.exec(
          `INSERT INTO photos (dropbox_id, path_lower, path_display, rev, content_hash, size, server_modified, taken_at, taken_source, kind, thumb_state, meta_state, date_media_info)
           VALUES (?, ?, ?, 'r', ?, 10, '2020-01-02T03:04:05Z', '2020-01-02T03:04:05Z', 'media_info', 'photo', 'done', 'done', '2020-01-02T03:04:05Z')`,
          `id:p${i}`, `/trips/p${i}.jpg`, `/Trips/p${i}.jpg`, `h-p${i}`,
        );
      }
    });
    await Promise.all(Array.from({ length: n }, (_, i) => workerEnv.BUCKET.put(`thumbs/id:p${i + 1}/sm.jpg`, `sm-bytes-of-p${i + 1}`, { customMetadata: { version: `h-p${i + 1}` } })));
    for (let i = 0; i < MAX_OPEN_BATCHES + 3; i++) await tick();
    expect(fake.created()).toHaveLength(MAX_OPEN_BATCHES);
    expect((await caps()).batches).toBe(MAX_OPEN_BATCHES);
  }, 20_000);

  it("puts a photo whose thumbnail is not in storage through the retry waits instead of sending it", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [a, b] = await photos(2);
    await workerEnv.BUCKET.delete("thumbs/id:p1/sm.jpg");
    await send();
    expect(fake.last().requests.map((r) => r.custom_id)).toEqual([String(b)]);
    expect(await row(a)).toMatchObject({ caption_state: "pending", caption_tries: 1, caption_error: "the 640 px thumbnail is not in storage" });
  });
});

describe("polling and results", () => {
  // A body that sends `text` and then nothing more, and never ends.
  const stalled = (text: string) => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(text)) }), { headers: { "content-type": "application/json" } });

  it("gives up on results that stall after the headers, keeps what came and reads the rest next time", async () => {
    const fake = fakeAnthropic();
    await enable();
    const [a, b] = await photos(2);
    await send();
    llm.timeout = 100;
    fake.on.results = (lines) => stalled(lines[0]);
    await receive(fake);
    expect([(await row(a)).caption_state, (await row(b)).caption_state].sort()).toEqual(["done", "pending"]);
    expect((await caps()).error).toBeTruthy();
    expect(await alarmAt()).not.toBeNull();
    fake.on.results = undefined;
    await age();
    await tick();
    expect([(await row(a)).caption_state, (await row(b)).caption_state]).toEqual(["done", "done"]);
  });

  it("gives up on a look at a batch that stalls after the headers", async () => {
    const fake = fakeAnthropic();
    await enable();
    await photos(1);
    await send();
    llm.timeout = 100;
    fake.on.retrieve = () => stalled('{"id":');
    await age();
    await tick();
    expect((await caps()).error).toBeTruthy();
  });

  it("stops reading results that are too large", async () => {
    const fake = fakeAnthropic();
    await enable();
    const [a] = await photos(1);
    await send();
    fake.on.results = () => new Response(`${JSON.stringify({ custom_id: "99999", pad: "x".repeat(10_000) })}\n`.repeat(900));
    await receive(fake);
    expect((await caps()).error).toContain("too large");
    expect((await row(a)).caption_state).toBe("pending");
  });

  it("looks at an open batch at an interval, not in a loop, and applies the captions when it has ended", async () => {
    await enable();
    const fake = fakeAnthropic();
    const ids = await photos(3);
    await send();
    const retrievals = () => fake.calls(/GET \/v1\/messages\/batches\/[\w-]+$/);
    await tick(); // not yet due
    await tick();
    expect(retrievals()).toBe(0);
    await age();
    await tick(); // due, and still working
    expect(retrievals()).toBe(1);
    expect(await caps()).toMatchObject({ inBatch: 3, batches: 1 });
    expect(await alarmAt()).toBeGreaterThan(Date.now() + POLL_EVERY - 5000);

    fake.end(fake.last(), (rs) => rs.map((r, i) => result.ok(r.custom_id, { caption: `Caption ${i}`, tags: ["x"] })));
    await age();
    await tick();
    expect(retrievals()).toBe(3); // the poll, then the SDK looks the batch up again for its results_url
    expect(fake.calls(/GET .*\/results$/)).toBe(1);
    for (const id of ids) {
      expect(await row(id)).toMatchObject({ caption_state: "done", caption_model: "claude-haiku-5-5", caption_error: null, caption_tries: 0, tags: '["x"]' });
    }
    expect(await libraryRows("SELECT COUNT(*) AS n FROM caption_batches")).toEqual([{ n: 0 }]);
    expect(await libraryRows("SELECT COUNT(*) AS n FROM caption_batch_photos")).toEqual([{ n: 0 }]);
    await fire(); // the alarm that was armed for the next look finds nothing to do, and nothing is armed after it
    expect(await alarmAt()).toBeNull();
    expect(await caps()).toMatchObject({ counts: { done: 3 }, inBatch: 0, batches: 0 });
  });

  it("matches results to photos by custom_id in any order, and tidies what the model wrote", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [a, b] = await photos(2);
    await send();
    const tags = ["Beach", "BEACH", " Golden  Retriever!", "", "sun-set", 7, ...Array.from({ length: 20 }, (_, i) => `tag number ${i}`)];
    await receive(fake, () => [result.ok(b, { caption: "  Second\n photo.  ", tags }), result.ok(a, { caption: "First photo." }), result.ok(99999, { caption: "Not ours." })]);
    expect(await row(a)).toMatchObject({ caption: "First photo.", tags: '["photo","test"]' });
    const second = await row(b);
    expect(second.caption).toBe("Second photo.");
    const t = JSON.parse(second.tags);
    expect(t.slice(0, 3)).toEqual(["beach", "golden retriever", "sun-set"]);
    expect(t).toHaveLength(15);
    expect(t.every((x: string) => x === x.toLowerCase())).toBe(true);
  });

  it("handles every kind of result: succeeded, errored, expired, canceled, refusal, truncated, and an answer that is not a caption", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [ok, apiErr, invalid, expired, canceled, refused, cut, junk, noCaption, tool] = await photos(10);
    await send();
    await receive(fake, () => [
      result.ok(ok),
      result.errored(apiErr, "api_error"),
      result.errored(invalid, "invalid_request_error"),
      result.expired(expired),
      result.canceled(canceled),
      result.refusal(refused),
      result.truncated(cut),
      result.ok(junk, { text: "not json" }),
      result.ok(noCaption, { text: '{"tags":["a"]}' }),
      result.stop(tool, "tool_use"),
    ]);
    expect(await row(ok)).toMatchObject({ caption_state: "done" });
    // A failure counts a try and waits (1 minute after the first), keeping the reason.
    for (const [id, why] of [[apiErr, "api_error: api_error happened"], [cut, "cut off at max_tokens"], [junk, "not JSON"], [noCaption, "no caption"], [tool, "unexpected stop_reason tool_use"]] as const) {
      const r = await row(id);
      expect(r, why).toMatchObject({ caption_state: "pending", caption_tries: 1 });
      expect(r.caption_error).toContain(why);
      expect(r.caption_after).toBeGreaterThan(Date.now() + waitAfter(1) - 5000);
    }
    // A request Anthropic called invalid, and a refusal, will be again: failed at once, retryable from the status screen.
    expect(await row(invalid)).toMatchObject({ caption_state: "failed", caption_error: "invalid_request_error: invalid_request_error happened" });
    expect(await row(refused)).toMatchObject({ caption_state: "failed", caption_error: "the model declined (general_harms)" });
    // Expired and canceled were never processed: nobody is to blame, they go again.
    for (const id of [expired, canceled]) expect(await row(id)).toMatchObject({ caption_state: "pending", caption_tries: 0, caption_error: null, caption_after: 0 });
    const s = await status();
    expect(s.failed.filter((f) => f.stage === "captions").map((f) => f.id).sort()).toEqual([invalid, refused].sort());
    expect(s.captions.counts).toMatchObject({ done: 1, failed: 2, pending: 7 });
    // The two that are ready again go in the next batch; those waiting out a retry do not.
    expect(s.captions).toMatchObject({ queued: 2, waiting: 5 });
  });

  it("retries a failed photo after growing waits, then leaves it failed until someone retries it", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [id] = await photos(1);
    for (let n = 1; n <= 5; n++) {
      await sql("UPDATE photos SET caption_after = 0");
      await send();
      expect(fake.created()).toHaveLength(n);
      await receive(fake, (rs) => rs.map((r) => result.truncated(r.custom_id)));
      const r = await row(id);
      expect(r.caption_tries).toBe(n);
      if (n < 5) {
        expect(r.caption_state).toBe("pending");
        expect(r.caption_after - Date.now()).toBeLessThanOrEqual(waitAfter(n));
        expect(r.caption_after - Date.now()).toBeGreaterThan(waitAfter(n) - 10_000);
      } else {
        expect(r).toMatchObject({ caption_state: "failed", caption_after: 0 });
      }
    }
    expect([1, 2, 3, 4].map(waitAfter)).toEqual([60_000, 300_000, 1_500_000, 7_500_000]);
    await send();
    expect(fake.created()).toHaveLength(5); // failed photos are not sent

    const vi = { cookie: await viewerCookie() };
    const ed = await signIn("Ed", "editor");
    expect((await call("POST", "/api/status/retry", undefined, vi.cookie)).status).toBe(403);
    expect(await J(await call("POST", "/api/status/retry", undefined, ed.cookie))).toEqual({ retried: 1 });
    expect(await row(id)).toMatchObject({ caption_state: "pending", caption_tries: 0, caption_error: null });
    await send();
    expect(fake.created()).toHaveLength(6);
    await receive(fake);
    expect(await row(id)).toMatchObject({ caption_state: "done" });
  });

  it("re-captions a photo whose content changed: the old caption goes, and a result for the old content is not kept", async () => {
    await enable();
    await link();
    const fake = fakeAnthropic();
    const [a, b] = await photos(2);
    await send();
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "A dog on a beach", tags: ["dog"] })));
    expect(await row(a)).toMatchObject({ caption_state: "done", caption: "A dog on a beach" });
    expect(await searchIds("beach")).toHaveLength(2);

    // Dropbox now has other bytes at p1's path. The caption of the old picture is gone, and the photo is pending again.
    await sql("INSERT INTO sync_state (key, value) VALUES ('cursor', 'c0')"); // a change feed, not a full listing
    const dropbox = fakeDropbox(page([file("p1", "/Trips/p1.jpg", "h-new")], "c1"));
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await tick();
    expect(dropbox.remaining()).toBe(0);
    expect(await row(a)).toMatchObject({ caption_state: "pending", caption: null, tags: null, caption_model: null, caption_tries: 0, content_hash: "h-new" });
    expect(await searchIds("beach")).toEqual([b]);
    // Its new thumbnail is sent, and only that one.
    await send();
    expect(fake.created()).toHaveLength(2);
    expect(fake.last().requests.map((r) => r.custom_id)).toEqual([String(a)]);
    expect(sentImage(fake.last().requests[0])).toBe("w640h480:id:p1"); // the thumbnail Dropbox made for the new content
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "A cat on a sofa" })));
    expect(await row(a)).toMatchObject({ caption_state: "done", caption: "A cat on a sofa" });
    expect(await searchIds("sofa")).toEqual([a]);
  });

  it("keeps what people did to the tags when a photo is captioned again, and when its content changes", async () => {
    await enable();
    await link();
    const fake = fakeAnthropic();
    const [a] = await photos(1);
    const ed = await signIn("Ed", "editor");
    const tagRows = () => libraryRows("SELECT tag, source, removed FROM photo_tags WHERE photo_id = ? ORDER BY tag", a);
    await send();
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "A dog on a beach", tags: ["dog", "beach", "sand"] })));
    expect(await tagRows()).toEqual([{ tag: "beach", source: "model", removed: 0 }, { tag: "dog", source: "model", removed: 0 }, { tag: "sand", source: "model", removed: 0 }]);
    expect((await row(a)).tags).toBe('["beach","dog","sand"]');
    // A person adds one and takes one off.
    expect((await call("POST", "/api/photos/tags", { ids: [a], add: ["birthday"], remove: ["sand"] }, ed.cookie)).status).toBe(200);
    expect((await row(a)).tags).toBe('["beach","birthday","dog"]');

    // A new caption replaces the model's tags only: "sand" stays removed even though it says it again, "sun" is new,
    // "beach" and "dog" are gone, and the person's tag is as it was.
    await libraryRows("UPDATE photos SET caption_state = 'pending', caption_after = 0 WHERE id = ?", a);
    await send();
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "A sunny day", tags: ["sun", "sand", "birthday"] })));
    expect(await tagRows()).toEqual([
      { tag: "birthday", source: "user", removed: 0 }, { tag: "sand", source: "model", removed: 1 }, { tag: "sun", source: "model", removed: 0 },
    ]);
    expect((await row(a)).tags).toBe('["birthday","sun"]');
    expect(await searchIds("sun")).toEqual([a]);
    expect(await searchIds("dog")).toEqual([]);

    // New content at the path: the model's tags go with its caption, a person's tags and removals stay.
    await sql("INSERT INTO sync_state (key, value) VALUES ('cursor', 'c0')");
    fakeDropbox(page([file("p1", "/Trips/p1.jpg", "h-new")], "c1"));
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await tick();
    expect(await tagRows()).toEqual([{ tag: "birthday", source: "user", removed: 0 }, { tag: "sand", source: "model", removed: 1 }]);
    expect(await row(a)).toMatchObject({ caption: null, tags: '["birthday"]', caption_state: "pending" });
    expect(await searchIds("sun")).toEqual([]);
    expect(await searchIds("birthday")).toEqual([a]);
  });

  it("discards a result for content that changed while the batch was open, and sends the photo again afterwards", async () => {
    await enable();
    await link();
    const fake = fakeAnthropic();
    const [a] = await photos(1);
    await send();
    await sql("INSERT INTO sync_state (key, value) VALUES ('cursor', 'c0')");
    fakeDropbox(page([file("p1", "/Trips/p1.jpg", "h-new")], "c1"));
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await tick();
    expect(await row(a)).toMatchObject({ caption_state: "pending", content_hash: "h-new" });
    // Still in the open batch: not sent again meanwhile.
    await send();
    expect(fake.created()).toHaveLength(1);
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "Old content" })));
    expect(await row(a)).toMatchObject({ caption_state: "pending", caption: null });
    expect((await caps()).messages).toBe(1); // the tokens were paid for, all the same
    await send();
    expect(fake.created()).toHaveLength(2);
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "New content" })));
    expect(await row(a)).toMatchObject({ caption_state: "done", caption: "New content" });
  });

  it("survives the object restarting with a batch open, and puts back photos whose request died with it", async () => {
    await enable();
    const fake = fakeAnthropic();
    const ids = await photos(2);
    await send();
    const batch = fake.last();
    // A request that never came back: its rows are there, but no batch id.
    const [c] = [await photo("c")];
    await sql(`INSERT INTO caption_batches (seq, batch_id, submitted_at) VALUES (50, NULL, ${Date.now()}); INSERT INTO caption_batch_photos (photo_id, seq, content_hash) VALUES (${c}, 50, 'h-c')`);
    await sql("UPDATE caption_usage SET submitted = submitted + 1"); // counted before the request that died
    expect(await libraryRows("SELECT submitted FROM caption_usage")).toEqual([{ submitted: 3 }]);
    fake.end(batch);
    await age();
    // A new instance on the same storage is the object after a restart: it knows nothing but what is stored.
    await runInDurableObject(libraryStub(), async (_old: Library, state) => {
      const fresh = new Library(state, { ...workerEnv, ANTHROPIC_API_KEY: KEY } as Env);
      await new Promise((r) => setTimeout(r, 20));
      await fresh.alarm();
    });
    await settle();
    for (const id of ids) expect(await row(id)).toMatchObject({ caption_state: "done" });
    expect(await libraryRows("SELECT * FROM caption_batches")).toEqual([]); // the dead request's row is gone
    expect(await libraryRows("SELECT * FROM caption_batch_photos")).toEqual([]);
    expect(await libraryRows("SELECT submitted FROM caption_usage")).toEqual([{ submitted: 2 }]); // c is not counted against the day
    // c was put back, not lost and not stuck: it goes in the next batch.
    await send();
    expect(fake.created()).toHaveLength(2);
    expect(fake.last().requests.map((r) => r.custom_id)).toEqual([String(c)]);
  });

  it("tries a batch's photos again when it vanished from Anthropic, and when it never ended", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [a, b] = await photos(2);
    await send();
    fake.gone(fake.last());
    await age();
    await tick();
    expect(await row(a)).toMatchObject({ caption_state: "pending", caption_tries: 1, caption_error: "the batch is gone from Anthropic" });
    await sql("UPDATE photos SET caption_after = 0");
    await send();
    expect(fake.created()).toHaveLength(2);
    await sql(`UPDATE caption_batches SET submitted_at = ${Date.now() - 27 * 3_600_000}`);
    await age();
    await tick();
    expect(await row(b)).toMatchObject({ caption_tries: 2, caption_error: "the batch did not end within its day" });
    expect(await libraryRows("SELECT * FROM caption_batches")).toEqual([]);
  });
});

describe("when the API cannot be used", () => {
  const errorOf = async () => (await caps()).error;
  const failures = (reason: (fake: ReturnType<typeof fakeAnthropic>) => void) => async () => {
    await enable();
    const fake = fakeAnthropic();
    const [id] = await photos(1);
    reason(fake);
    await send();
    return { fake, id };
  };

  it("backs off from a rate limit for as long as Anthropic says, without blaming the photos", async () => {
    const { id } = await failures((f) => (f.on.create = () => f.error(429, "rate_limit_error", { "retry-after": "900" })))();
    expect(await errorOf()).toContain("rate limiting");
    expect(await row(id)).toMatchObject({ caption_state: "pending", caption_tries: 0, caption_error: null });
    expect(await libraryRows("SELECT * FROM caption_batches")).toEqual([]);
    expect((await caps()).today).toBe(0); // nothing was sent, so nothing counts toward the cap
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 890_000);
  });

  it("says a refused key is refused, and tries again much later", async () => {
    const { id } = await failures((f) => (f.on.create = () => f.error(401, "authentication_error")))();
    expect(await errorOf()).toContain("refused the key");
    expect(await row(id)).toMatchObject({ caption_tries: 0 });
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 25 * 60_000);
  });

  it("backs off from a server error and clears the message once a call works", async () => {
    const { fake, id } = await failures((f) => (f.on.create = () => f.error(500, "api_error")))();
    expect(await errorOf()).toContain("500");
    expect(await alarmAt()).toBeGreaterThan(Date.now() + 50_000);
    fake.on.create = undefined;
    await age();
    await tick();
    expect(await errorOf()).toBeNull();
    expect(fake.created()).toHaveLength(1);
    expect(await row(id)).toMatchObject({ caption_tries: 0 });
  });

  it("halves a batch Anthropic will not take until the bad photo stands alone, and fails only that one", async () => {
    await enable();
    const fake = fakeAnthropic();
    const ids = await photos(4);
    const bad = String(ids[2]);
    fake.on.create = (requests) => (requests.some((r) => r.custom_id === bad) ? fake.error(400, "invalid_request_error") : undefined);
    await send();
    for (let i = 0; i < 8; i++) await tick(); // no waiting for the others: each retry goes at once
    const batches = fake.created().map((b) => b.requests.map((r) => r.custom_id));
    expect(batches.flat().sort()).toEqual(ids.filter((i) => String(i) !== bad).map(String).sort());
    expect(await row(ids[2])).toMatchObject({ caption_state: "pending", caption_tries: 1 });
    expect((await row(ids[2])).caption_error).toContain("400");
    expect((await caps()).error).toBeNull(); // the key and the service are fine
  });
});

describe("spend and the daily cap", () => {
  it("counts the tokens of every answer, shows the average and an estimated cost at the batch price", async () => {
    await enable();
    const fake = fakeAnthropic();
    const [a, b, c] = await photos(3);
    await send();
    await receive(fake, () => [
      result.ok(a, { usage: { input_tokens: 500, output_tokens: 100 } }),
      result.refusal(b), // 480 in, 3 out: billed all the same
      result.errored(c, "api_error"), // not billed, no tokens
    ]);
    const s = (await caps());
    expect(s).toMatchObject({ messages: 2, inputTokens: 980, outputTokens: 103, avgInputTokens: 490, avgOutputTokens: 51.5 });
    expect(s.costUsd).toBeCloseTo(((980 * INPUT_USD_PER_MTOK + 103 * OUTPUT_USD_PER_MTOK) / 1e6) * BATCH_DISCOUNT, 12);
    expect([INPUT_USD_PER_MTOK, OUTPUT_USD_PER_MTOK, BATCH_DISCOUNT]).toEqual([0.1, 0.5, 0.5]);
    // Per day too.
    expect(await libraryRows("SELECT submitted, messages, input_tokens, output_tokens FROM caption_usage")).toEqual([{ submitted: 3, messages: 2, input_tokens: 980, output_tokens: 103 }]);
    expect(USAGE.input_tokens).toBeGreaterThan(0);
  });

  it("has a generous default, is set by the owner alone, and refuses nonsense", async () => {
    const owner = await signIn("Own", "owner");
    const ed = await signIn("Ed", "editor");
    expect((await caps()).perDay).toBe(CAP_DEFAULT);
    expect(CAP_DEFAULT).toBe(60_000);
    expect((await call("PUT", "/api/captions/cap", { perDay: 5 }, ed.cookie)).status).toBe(403);
    expect((await call("PUT", "/api/captions/cap", { perDay: 5 })).status).toBe(401);
    for (const body of [{}, { perDay: -1 }, { perDay: 1.5 }, { perDay: "5" }, { perDay: 1e12 }]) {
      expect((await call("PUT", "/api/captions/cap", body, owner.cookie)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await J(await call("PUT", "/api/captions/cap", { perDay: 5 }, owner.cookie))).toEqual({ perDay: 5 });
    expect((await caps()).perDay).toBe(5);
  });

  it("stops sending when the day's cap is reached, says so, and goes on the next day", async () => {
    await enable();
    const fake = fakeAnthropic();
    const owner = await signIn("Own", "owner");
    await photos(12);
    await call("PUT", "/api/captions/cap", { perDay: 5 }, owner.cookie);
    await settle();
    await send();
    expect(fake.created()).toHaveLength(1);
    expect(fake.last().requests).toHaveLength(5);
    expect(await caps()).toMatchObject({ perDay: 5, today: 5, capReached: true, queued: 7 });
    await receive(fake);
    for (let i = 0; i < 3; i++) await send();
    expect(fake.created()).toHaveLength(1); // the rest wait for tomorrow
    const midnight = Date.parse(new Date().toISOString().slice(0, 10)) + 86_400_000;
    expect(await alarmAt()).toBe(midnight);
    // Tomorrow.
    await sql("UPDATE caption_usage SET day = '2000-01-01'");
    await send();
    expect(fake.created()).toHaveLength(2);
    expect(fake.last().requests).toHaveLength(5);
    expect(await caps()).toMatchObject({ today: 5, capReached: true, queued: 2 });
    // Raising it lets the rest go; 0 pauses.
    await call("PUT", "/api/captions/cap", { perDay: 0 }, owner.cookie);
    await send();
    expect(fake.created()).toHaveLength(2);
    await call("PUT", "/api/captions/cap", { perDay: 100 }, owner.cookie);
    await settle();
    await send();
    expect(fake.created()).toHaveLength(3);
    expect(fake.last().requests).toHaveLength(2);
  });
});

// ---- the text index ----
const searchIds = async (q: string, cookie?: string) =>
  ((await J(await call("GET", `/api/photos?q=${encodeURIComponent(q)}`, undefined, cookie ?? await viewerCookie()))) as PhotosResponse).photos.map((p) => p.id);
const textRows = () => libraryRows<{ rowid: number }>("SELECT rowid FROM photo_text ORDER BY rowid").then((r) => r.map((x) => x.rowid));

describe("the text index follows the photos", () => {
  it("indexes a caption and tags when the stage writes them, and the path from the start", async () => {
    await enable();
    const fake = fakeAnthropic();
    const a = await photo("a", { path: "/Trips/Italy 2019/IMG_0001.jpg" });
    expect(await searchIds("italy")).toEqual([a]); // the folder, before any caption
    expect(await searchIds("img_0001")).toEqual([a]); // the file name
    expect(await searchIds("sunset")).toEqual([]);
    await send();
    await receive(fake, (rs) => rs.map((r) => result.ok(r.custom_id, { caption: "A golden retriever at sunset.", tags: ["dog", "birthday cake"] })));
    expect(await searchIds("sunset")).toEqual([a]);
    expect(await searchIds("retriev")).toEqual([a]);
    expect(await searchIds("birthday cake")).toEqual([a]); // a tag with a space is a phrase of words
    expect(await searchIds("italy sunset")).toEqual([a]);
  });

  it("follows a rename, hides what Dropbox deleted, and drops what is purged or excluded", async () => {
    await link();
    const a = await photo("a", { path: "/Old/one.jpg" });
    const b = await photo("b", { path: "/Old/two.jpg" });
    const c = await photo("c", { path: "/Keep/three.jpg" });
    await sql("UPDATE photos SET caption = 'a lighthouse' WHERE dropbox_id = 'id:b'");
    expect(await textRows()).toEqual([a, b, c]);
    // a moves to a new folder (same file id), b is deleted.
    fakeDropbox(page([file("a", "/New/one.jpg", "h-a"), deleted("/Old/two.jpg")], "c1"));
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await tick();
    expect(await searchIds("old")).toEqual([]);
    expect(await searchIds("new")).toEqual([a]);
    expect(await searchIds("lighthouse")).toEqual([]); // tombstoned: not found, though its row waits for the purge
    expect(await textRows()).toEqual([a, b, c]);
    // The purge happens when a full listing ends, a week after the deletion.
    await sql(`UPDATE photos SET deleted_at = '2020-01-01T00:00:00Z' WHERE dropbox_id = 'id:b'`);
    await sql("DELETE FROM sync_state WHERE key = 'cursor'");
    fakeDropbox(page([file("a", "/New/one.jpg", "h-a"), file("c", "/Keep/three.jpg", "h-c")], "c2"));
    await runInDurableObject(libraryStub(), (l: Library) => l.requestSync());
    await tick();
    expect(await libraryRows("SELECT id FROM photos ORDER BY id")).toEqual([{ id: a }, { id: c }]);
    expect(await textRows()).toEqual([a, c]);
    // An excluded folder leaves the index at once.
    const owner = await signIn("Own", "owner");
    fakeDropbox(page([], "c3"));
    expect((await call("PUT", "/api/exclude-prefixes", { prefixes: ["/keep"] }, owner.cookie)).status).toBe(200);
    await settle();
    expect(await textRows()).toEqual([a]);
  });
});

describe("GET /api/photos?q=", () => {
  async function library() {
    const spec: [string, string, string, string | null, string[]][] = [
      ["a", "/Trips/Italy 2019/IMG_0001.jpg", "2019-05-01T10:00:00Z", "A golden retriever running on a beach at sunset", ["dog", "beach", "sunset"]],
      ["b", "/Trips/Italy 2019/IMG_0002.jpg", "2019-05-02T10:00:00Z", "Two children eating pizza at a table outside a cafe", ["pizza", "children", "cafe"]],
      ["c", "/Home/Birthday/cake.jpg", "2020-03-01T10:00:00Z", "A birthday cake with candles on a kitchen counter", ["birthday cake", "candles"]],
      ["d", "/Home/dog park.jpg", "2021-06-01T10:00:00Z", "A dog catching a frisbee in a park", ["dog", "frisbee", "park"]],
      ["e", "/Home/plain.jpg", "2021-07-01T10:00:00Z", null, []],
    ];
    const id: Record<string, number> = {};
    for (const [n, path, takenAt, caption, tags] of spec) {
      id[n] = await seed(n, { path, takenAt });
      if (caption) await sql(`UPDATE photos SET caption = '${caption}', tags = '${JSON.stringify(tags)}' WHERE id = ${id[n]}`);
    }
    return { id, cookie: await viewerCookie() };
  }

  it("ANDs its words, matches the last as a prefix, and lists the newest first", async () => {
    const { id, cookie } = await library();
    expect(await searchIds("dog", cookie)).toEqual([id.d, id.a]);
    expect(await searchIds("dog beach", cookie)).toEqual([id.a]);
    expect(await searchIds("bea", cookie)).toEqual([id.a]); // the last word is a prefix
    expect(await searchIds("bea dog", cookie)).toEqual([]); // the others are whole words
    expect(await searchIds("GOLDEN retr", cookie)).toEqual([id.a]);
    expect(await searchIds("italy", cookie)).toEqual([id.b, id.a]); // folder name
    expect(await searchIds("img_0002", cookie)).toEqual([id.b]); // file name
    expect(await searchIds("img 0002", cookie)).toEqual([id.b]);
    expect(await searchIds("birthday cake", cookie)).toEqual([id.c]); // path, caption and tag
    expect(await searchIds("candles", cookie)).toEqual([id.c]);
    expect(await searchIds("zebra", cookie)).toEqual([]);
    expect(await searchIds("café", cookie)).toEqual([id.b]); // diacritics fold
    // No q, or an empty one: everything.
    expect(await searchIds("", cookie)).toHaveLength(5);
    expect(await searchIds("   ", cookie)).toHaveLength(5);
  });

  it("is plain text whatever is typed: nothing in it is query syntax", async () => {
    const { id, cookie } = await library();
    await sql("INSERT INTO sync_state (key, value) VALUES ('probe', '1')");
    const hostile = [
      '"', '""', 'dog"', '"dog', 'dog" OR "', '*', 'dog*', '-dog', '^dog', 'dog AND beach', 'dog OR cake', 'NOT dog', 'NEAR(dog beach)', 'NEAR(dog beach, 2)',
      'caption:cake', 'tags:dog', 'path:italy', '{caption tags}: dog', '(dog', 'dog)', ')(', '()', 'dog AND (beach', "'; DROP TABLE photos; --", "dog' OR '1'='1",
      '\\', '%', '_', '\u0000dog', 'dog\u0000', 'photo_text MATCH', '*:*', 'a b c d e f g h i j k l m n o p',
    ];
    for (const q of hostile) {
      const r = await call("GET", `/api/photos?q=${encodeURIComponent(q)}`, undefined, cookie);
      expect(r.status, q).toBe(200);
    }
    expect(await libraryRows("SELECT COUNT(*) AS n FROM photos")).toEqual([{ n: 5 }]);
    expect(await libraryRows("SELECT value FROM sync_state WHERE key = 'probe'")).toEqual([{ value: "1" }]);
    // Words in it are words: an operator is not one, and a column name is not a filter.
    expect(await searchIds("dog AND beach", cookie)).toEqual([]);
    expect(await searchIds("dog OR cake", cookie)).toEqual([]);
    expect(await searchIds("caption:cake", cookie)).toEqual([]);
    expect(await searchIds("NEAR(dog beach)", cookie)).toEqual([]);
    expect(await searchIds('dog" OR "cake', cookie)).toEqual([]);
    expect(await searchIds("dog*", cookie)).toEqual([id.d, id.a]); // a star is punctuation, not a wildcard of its own
    expect(await searchIds("-dog", cookie)).toEqual([id.d, id.a]);
    expect(await searchIds("!!!", cookie)).toEqual([]); // nothing to look for
    expect((await call("GET", `/api/photos?q=${"x".repeat(201)}`, undefined, cookie)).status).toBe(400);
    expect(await searchIds("x".repeat(200), cookie)).toEqual([]);
  });

  it("looks in one column when asked: caption, tags or path", async () => {
    const { id, cookie } = await library();
    const ids = async (query: string) => ((await J(await call("GET", `/api/photos?${query}`, undefined, cookie))) as PhotosResponse).photos.map((p) => p.id);
    expect(await ids("q=dog&in=tags")).toEqual([id.d, id.a]);
    expect(await ids("q=dog&in=caption")).toEqual([id.d]); // a's caption says retriever
    expect(await ids("q=dog&in=path")).toEqual([id.d]); // "dog park.jpg"
    expect(await ids("q=italy&in=path")).toEqual([id.b, id.a]);
    expect(await ids("q=italy&in=tags")).toEqual([]);
    expect(await ids("q=italy&in=caption")).toEqual([]);
    expect(await ids("q=frisbee&in=caption")).toEqual([id.d]);
    expect(await ids("q=pizza&in=path")).toEqual([]);
    // Every word must be in that column, the last as a prefix.
    expect(await ids("q=dog beach&in=tags")).toEqual([id.a]);
    expect(await ids("q=dog beach&in=caption")).toEqual([]); // a's caption has beach but not dog
    expect(await ids("q=dog catch&in=caption")).toEqual([id.d]);
    expect(await ids("q=bea&in=tags")).toEqual([id.a]);
    expect(await ids("q=cand&in=tags")).toEqual([id.c]);
    // Quotes and operators stay words inside a column too.
    expect(await ids(`q=${encodeURIComponent('dog" OR "cake')}&in=caption`)).toEqual([]);
    expect(await ids(`q=${encodeURIComponent('"dog"')}&in=tags`)).toEqual([id.d, id.a]);
    expect(await ids(`q=${encodeURIComponent('dog" tags : "')}&in=path`)).toEqual([]);
    expect(await ids("q=dog&in=")).toEqual([id.d, id.a]); // empty: all three, as without `in`
    expect(await ids("in=tags")).toHaveLength(5); // nothing to look for: everything
    expect(await ids("q=!!!&in=tags")).toEqual([]);
    for (const bad of ["body", "TAGS", "photo_text", "caption tags", "%7Bcaption%7D", "id"]) {
      expect((await call("GET", `/api/photos?q=dog&in=${bad}`, undefined, cookie)).status, bad).toBe(400);
      expect((await call("GET", `/api/photos?in=${bad}`, undefined, cookie)).status, bad).toBe(400);
      expect((await call("GET", `/api/faces?q=dog&in=${bad}`, undefined, cookie)).status, bad).toBe(400);
    }
  });

  it("builds a column filter that quotes every word", () => {
    expect(ftsQuery("dog beach")).toBe('"dog" "beach"*');
    expect(ftsQuery("dog beach", "tags")).toBe('tags : ("dog" "beach"*)');
    expect(ftsQuery('a"b c', "caption")).toBe('caption : ("a""b" "c"*)');
    expect(ftsQuery("!!!", "path")).toBeNull();
    expect(() => ftsQuery("dog", "photo_text")).toThrow(/^invalid/);
  });

  it("combines with people, dates, folders and the cursor", async () => {
    const { id, cookie } = await library();
    // Mum is in a, c and d.
    const { face, findFaces } = await import("./runner-helpers");
    const ed = await signIn("Ed", "editor");
    const fa = (await findFaces(id.a, [face(0)]))[0];
    await findFaces(id.b, []);
    const fc = (await findFaces(id.c, [face(0)]))[0];
    const fd = (await findFaces(id.d, [face(0)]))[0];
    const mum = (await J(await call("PATCH", `/api/faces/${fa}`, { newPerson: "Mum" }, ed.cookie))).person.id;
    await call("PATCH", "/api/faces", { ids: [fc, fd], personId: mum }, ed.cookie);
    const get = async (query: string) => (await J(await call("GET", `/api/photos?${query}`, undefined, cookie))) as PhotosResponse;
    const ids = async (query: string) => (await get(query)).photos.map((p) => p.id);
    expect(await ids(`q=dog&people=${mum}`)).toEqual([id.d, id.a]);
    expect(await ids(`q=cake&people=${mum}`)).toEqual([id.c]);
    expect(await ids(`q=pizza&people=${mum}`)).toEqual([]);
    expect(await ids("q=dog&from=2021-01-01")).toEqual([id.d]);
    expect(await ids("q=dog&to=2021-01-01")).toEqual([id.a]);
    expect(await ids("q=dog&prefix=/home")).toEqual([id.d]);
    expect(await ids("q=dog&prefix=/trips/italy 2019")).toEqual([id.a]);
    expect(await ids(`q=c&people=${mum}&mode=any&from=2020-01-01&prefix=/Home`)).toEqual([id.d, id.c]); // "c" is a prefix: catching, cake
    // The keyset cursor walks a search page by page, newest first, with nothing repeated or missed.
    const one = await get("q=jpg&limit=2");
    expect(one.photos.map((p) => p.id)).toEqual([id.e, id.d]);
    expect(one.nextCursor).not.toBeNull();
    const two = await get(`q=jpg&limit=2&cursor=${encodeURIComponent(one.nextCursor!)}`);
    expect(two.photos.map((p) => p.id)).toEqual([id.c, id.b]);
    const three = await get(`q=jpg&limit=2&cursor=${encodeURIComponent(two.nextCursor!)}`);
    expect(three.photos.map((p) => p.id)).toEqual([id.a]);
    expect(three.nextCursor).toBeNull();
  });

  it("returns the caption and the tags in a photo's detail", async () => {
    const { id, cookie } = await library();
    const d = (await J(await call("GET", `/api/photos/${id.a}`, undefined, cookie))) as PhotoDetail;
    expect(d).toMatchObject({ caption: "A golden retriever running on a beach at sunset", tags: ["dog", "beach", "sunset"] });
    expect(await J(await call("GET", `/api/photos/${id.e}`, undefined, cookie))).toMatchObject({ caption: null, tags: [] });
  });
});

describe("parseCaption", () => {
  it("refuses what is not a caption", () => {
    const msg = (stop_reason: string, content: unknown[]) => ({ stop_reason, content, stop_details: null }) as never;
    expect(parseCaption(msg("end_turn", [{ type: "thinking", thinking: "" }, { type: "text", text: '{"caption":"x","tags":["a"]}' }]))).toEqual({ caption: "x", tags: ["a"] });
    expect(parseCaption(msg("end_turn", [{ type: "thinking", thinking: "" }]))).toMatchObject({ permanent: false });
    expect(parseCaption(msg("refusal", []))).toEqual({ error: "the model declined", permanent: true });
    expect(parseCaption(msg("max_tokens", []))).toMatchObject({ permanent: false });
  });
});
