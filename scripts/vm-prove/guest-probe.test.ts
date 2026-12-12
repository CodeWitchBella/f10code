import { assert, it } from "@effect/vitest";

import { findText, secretFor } from "./guest-probe.ts";

it("sends a secret's first bytes, and hashes each match so the host tells whole copies apart", () => {
  const value = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";
  const secret = secretFor("secret", value);
  const piece = Buffer.from(secret.needle.base64, "base64");
  assert.strictEqual(piece.toString(), value.slice(0, 16));
  assert.strictEqual(
    Buffer.from(secretFor("short", "0123456789ab").needle.base64, "base64").toString(),
    "012345",
  );
  const other = `${value.slice(0, 20)}-a-different-token-entirely`;
  const data = Buffer.from(
    `${value}\nTOKEN=${value.slice(1)}\x00OTHER=${other}\x00CLAUDE_CODE_OAUTH_TOKEN=${value}x\n${value.slice(0, 30)}`,
  );
  const found = findText(data, piece, secret.needle.length);
  assert.strictEqual(found.count, 4);
  assert.strictEqual(found.hashes[secret.sha256], 2);
  assert.strictEqual(found.hashes["cut off"], 1);
});
