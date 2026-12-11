import { describe, expect, it } from "vitest";

// The router reads `location` when it loads.
Object.assign(globalThis, { location: { origin: "https://photos.test", pathname: "/", search: "" } });
Object.assign(globalThis, { addEventListener: () => {}, history: {} });
const { returnPath, signInUrl } = await import("../src/client/router");

describe("returning after sign-in", () => {
  it("returns only to a path of this site", () => {
    expect(returnPath("?next=%2Ftv%3Fcode%3DABCD-EFGH")).toBe("/tv?code=ABCD-EFGH");
    expect(returnPath("?next=/account")).toBe("/account");
    for (const bad of ["", "?next=", "?next=https://evil.example/", "?next=//evil.example", "?next=/%5Cevil.example", "?next=%2F%5Cevil.example",
      "?next=evil.example", "?next=javascript:alert(1)", "?next=/login", "?next=/register%3Finvite%3Dx", "?next=%2F%2Fevil.example%2F"]) {
      expect(returnPath(bad), bad).toBe("/");
    }
  });

  it("builds the sign-in link", () => {
    expect(signInUrl("/login", "/tv?code=A-B")).toBe("/login?next=%2Ftv%3Fcode%3DA-B");
    expect(signInUrl("/login", "/")).toBe("/login");
  });
});
