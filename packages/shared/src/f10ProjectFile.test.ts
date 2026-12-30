import { describe, expect, it } from "@effect/vitest";
import { F10_PROJECT_FILE_MAX_SIZE } from "@t3tools/contracts/f10ProjectFile";
import * as Result from "effect/Result";

import {
  buildF10ProjectFileJsonSchema,
  parseF10ProjectFile,
  replaceF10VmSetup,
} from "./f10ProjectFile.ts";

const problem = (text: string) => Result.getOrUndefined(Result.flip(parseF10ProjectFile(text)));

describe(".f10code.yaml", () => {
  it("reads a setup, and says where a file that a branch chose is wrong", () => {
    expect(parseF10ProjectFile("# nothing yet\n")).toEqual(Result.succeed({}));
    expect(
      parseF10ProjectFile(
        'vmSetup:\n  copy: [a.lock, "**/Cargo.toml"]\n  run: |\n    one\n    two\n',
      ),
    ).toEqual(Result.succeed({ vmSetup: { copy: ["a.lock", "**/Cargo.toml"], run: "one\ntwo" } }));
    for (const [text, expected] of [
      ["vmSetup:\n  run: x\n  steps: 1\n", "Line 3, column 3: Unknown key at vmSetup.steps"],
      ["vmSetup:\n  copy: [a]\n", "Missing key at vmSetup.run"],
      ["vmSetup:\n  run: x\n  run: y\n", 'Line 3, column 3: The key "run" is there twice.'],
      ["vmSetup:\n  copy: [a, ../b]\n  run: x\n", "Line 2, column 13: Expected a path"],
      ["vmSetup:\n  copy: [.]\n  run: x\n", "Expected a path"],
      // Git would copy nothing for these unquoted patterns, if YAML didn't lose them.
      ["vmSetup:\n  copy:\n    - *.lock\n  run: x\n", "Line 3, column 7: Aliases aren't supported"],
      ["vmSetup:\n  copy:\n    - !x\n  run: x\n", "Line 3, column 7: Tags aren't supported"],
      ["a: &a [x, x]\nvmSetup:\n  copy: [*a, *a]\n  run: x\n", "Aliases aren't supported"],
      ["vmSetup: {run: !!js/function 'x'}\n", "Tags aren't supported"],
      ["__proto__: {vmSetup: {run: x}}\n", "Unknown key"],
      ["vmSetup: {run: x}\n---\nvmSetup: {run: y}\n", "multiple documents"],
      ["[".repeat(F10_PROJECT_FILE_MAX_SIZE), "Line 1"],
      ["#".repeat(F10_PROJECT_FILE_MAX_SIZE + 1), "larger than 128 KiB"],
    ] as const) {
      expect(problem(text)).toContain(expected);
    }
  });

  it("replaces the setup and leaves the rest of the file as it was, or refuses", () => {
    const vmSetup = { copy: ["*.lock"], run: "one  \ntwo" };
    const section = 'vmSetup:\n  copy:\n    - "*.lock"\n  run: |\n    one\n    two\n';
    const crlf = section.replaceAll("\n", "\r\n");
    for (const [before, after] of [
      ["", `# yaml-language-server: $schema=https://f10code.app/schema/f10code.json\n${section}`],
      ["$schema:   a", `$schema:   a\n${section}`],
      [
        "vmSetup:\n  run: |+\n    old\n\n# about it\n$schema:   a # why\n",
        `${section}# about it\n$schema:   a # why\n`,
      ],
      ["vmSetup: {run: old} # c\n\n# next\n$schema: a\n", `${section}\n# next\n$schema: a\n`],
      ["# top\r\nvmSetup:\r\n  run: old\r\n$schema: a\r\n", `# top\r\n${crlf}$schema: a\r\n`],
      // The parser counts the comments after an indented one to the list.
      [
        "vmSetup:\n  run: old\n  copy:\n    - a\n    # c\n\n# next\n$schema: a\n",
        `${section}\n# next\n$schema: a\n`,
      ],
      ["vmSetup:\r\n  run: old\r\n  copy:\r\n    - a\r\n    # c\r\n# last", `${crlf}# last`],
    ] as const) {
      expect(replaceF10VmSetup(before, vmSetup)).toEqual(Result.succeed(after));
    }
    for (const unsafe of ["{$schema: a}\n", "$schema: a\n...\n", "other: 1\n", "- a\n"]) {
      expect(Result.isFailure(replaceF10VmSetup(unsafe, vmSetup))).toBe(true);
    }
  });

  // After a change to the schema, run this file with `-u` last to write it.
  it("is described by the JSON Schema that f10code.app publishes", async () => {
    await expect(
      `${JSON.stringify(buildF10ProjectFileJsonSchema(), null, 2)}\n`,
    ).toMatchFileSnapshot("../../../vm-fork/site/schema/f10code.json");
  });
});
