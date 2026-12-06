import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { BUILD_ID, checkBuild, isNewerBuild } from "../src/worker/build";
import type { Directory } from "../src/worker/directory";
import type { Library } from "../src/worker/library";
import { directoryStub, libraryStub } from "./helpers";

describe("build identity", () => {
  it("orders builds by their timestamp", () => {
    expect(isNewerBuild("1001", "1000")).toBe(true);
    expect(isNewerBuild("1000", "1000")).toBe(false);
    expect(isNewerBuild("999", "1000")).toBe(false);
    expect(isNewerBuild("10000", "9999")).toBe(true); // numerically, not as text
    expect(isNewerBuild("", "1000")).toBe(false);
    expect(isNewerBuild("abc", "1000")).toBe(false);
  });

  it("aborts only for a newer caller", () => {
    const abort = vi.fn();
    checkBuild(BUILD_ID, abort);
    checkBuild(String(Number(BUILD_ID) - 1), abort);
    checkBuild("garbage", abort);
    expect(abort).not.toHaveBeenCalled();
    checkBuild(String(Number(BUILD_ID) + 1), abort);
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("leaves the Library and the Directory running for a same or older caller", async () => {
    for (const [stub, name] of [[libraryStub(), "library"], [directoryStub(), "directory"]] as const) {
      await runInDurableObject(stub as never, async (o: Library | Directory, state) => {
        const abort = vi.spyOn(state, "abort").mockImplementation(() => undefined);
        o.checkBuild(BUILD_ID);
        o.checkBuild("1");
        expect(abort, name).not.toHaveBeenCalled();
        o.checkBuild(String(Number(BUILD_ID) + 1));
        expect(abort, name).toHaveBeenCalledTimes(1);
      });
    }
  });

  it("reports the build on the status", async () => {
    await runInDurableObject(libraryStub(), (l: Library) => expect(l.status().build).toBe(BUILD_ID));
  });
});
