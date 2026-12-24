import { describe, expect, it } from "vite-plus/test";

import { clampLength, truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });
});

describe("clampLength", () => {
  it("stays within the UTF-16 length and never splits a character", () => {
    expect(clampLength("abc", 3)).toBe("abc");
    expect(clampLength("ab😀", 3)).toBe("ab");
    expect(clampLength("😀😀", 3)).toBe("😀");
    expect(clampLength("👍🏽x", 3)).toBe("");
    expect(clampLength("e\u0301e\u0301", 3)).toBe("e\u0301");
  });
});
