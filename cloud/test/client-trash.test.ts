import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoredCount, restorePhotos, trashPhotos } from "../src/client/trash";

// The client's router reads `location` when it is first imported.
vi.hoisted(() => vi.stubGlobal("location", { pathname: "/", search: "" }));

const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

// A fetch that answers each POST with the ids it was sent, except the `failing`th (counting from 1), which is a 500.
function stubFetch(failing: number) {
  const sent: number[][] = [];
  vi.stubGlobal("location", { pathname: "/", search: "" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { ids: number[] };
      sent.push(body.ids);
      if (sent.length === failing) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      return new Response(JSON.stringify({ ids: body.ids }));
    }),
  );
  return sent;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("trashPhotos", () => {
  it("sends the ids in chunks of 200 and reports all of them", async () => {
    const sent = stubFetch(0);
    const r = await trashPhotos(ids(450));
    expect(sent.map((s) => s.length)).toEqual([200, 200, 50]);
    expect(r).toEqual({ done: ids(450), error: "" });
  });

  it("reports exactly the first chunk as done when the second fails, and never sends the rest", async () => {
    const sent = stubFetch(2);
    const r = await trashPhotos(ids(450));
    expect(r.done).toEqual(ids(200));
    expect(r.error).toBe("boom");
    expect(sent).toHaveLength(2);
  });

  it("reports nothing as done when the first chunk fails", async () => {
    stubFetch(1);
    expect(await trashPhotos(ids(10))).toEqual({ done: [], error: "boom" });
  });
});

describe("restorePhotos", () => {
  it("throws when a later chunk fails, but still counts the restore of the chunks that went through", async () => {
    stubFetch(2);
    const before = restoredCount();
    await expect(restorePhotos(ids(450))).rejects.toThrow("boom");
    expect(restoredCount()).toBe(before + 1);
  });

  it("does not count a restore that restored nothing", async () => {
    stubFetch(1);
    const before = restoredCount();
    await expect(restorePhotos(ids(10))).rejects.toThrow("boom");
    expect(restoredCount()).toBe(before);
  });
});
