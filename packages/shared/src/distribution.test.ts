import { describe, expect, it } from "@effect/vitest";

import { mentionsUpstream, withProductName } from "./distribution.ts";

describe("withProductName", () => {
  it.each([
    ["Notices used by T3 Code.", "Notices used by F10 Code."],
    ["Der T3-Code-Server läuft.", "Der F10-Code-Server läuft."],
    ["Or run `t3 up --lan`.", "Or run `f10 up --lan`."],
    ['"t3 pair"', '"f10 pair"'],
    ["to run `t3`.", "to run `f10`."],
    // A template literal's source escapes its backticks.
    ["to run \\`t3\\`.", "to run \\`f10\\`."],
  ])("renames %j", (text, renamed) => {
    expect(withProductName(text)).toBe(renamed);
    expect(mentionsUpstream(text)).toBe(true);
  });

  it.each(["t3code://pair", "~/.t3/userdata", "`t3code`", "`t3?`"])("leaves %j alone", (text) => {
    expect(withProductName(text)).toBe(text);
    expect(mentionsUpstream(text)).toBe(false);
  });
});
