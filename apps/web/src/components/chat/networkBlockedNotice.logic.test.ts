import { describe, expect, it } from "vite-plus/test";

import { allowlistCandidateHost } from "./networkBlockedNotice.logic";

describe("allowlistCandidateHost", () => {
  it.each([
    ["example.org", "example.org"],
    ["Registry.NPMJS.org.", "registry.npmjs.org"],
    // T3's own routes deny paths, not hosts; an allowlist entry would change nothing.
    ["git.t3.internal", null],
    ["api.t3.internal", null],
    ["t3.internal", null],
    ["  ", null],
  ])("offers %j to the allowlist as %j", (hostname, expected) => {
    expect(allowlistCandidateHost(hostname)).toBe(expected);
  });
});
