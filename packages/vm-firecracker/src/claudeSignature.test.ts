// oxlint-disable effecttsgo/node-builtin-import -- the fixtures are read as exact bytes before any Effect runs.
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";

import { verifyClaudeManifest } from "./claudeSignature.ts";

// Claude Code 2.1.345's release files, as downloads.claude.ai served them.
const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/claude-2.1.345/${name}`, import.meta.url));
const manifest = fixture("manifest.json");
const signature = fixture("manifest.json.sig").toString("utf8");

describe("verifyClaudeManifest", () => {
  it("accepts a real release's manifest signed with Anthropic's key", () => {
    assert.isTrue(verifyClaudeManifest(manifest, signature));
  });

  it("refuses a changed manifest and a missing signature", () => {
    const tampered = Buffer.from(manifest);
    tampered.write("0", manifest.indexOf('"checksum": "') + 13);
    assert.isFalse(verifyClaudeManifest(tampered, signature));
    assert.isFalse(verifyClaudeManifest(manifest, ""));
    assert.isFalse(verifyClaudeManifest(manifest, "<html>Not found</html>"));
  });
});
