import { assert, it } from "@effect/vitest";

import { countText, secretNeedle } from "./guest-probe.ts";

it("sends only a secret's first bytes, which still find every full copy", () => {
  const secret = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";
  const piece = Buffer.from(secretNeedle("secret", secret).base64, "base64");
  assert.strictEqual(piece.toString(), secret.slice(0, 16));
  assert.strictEqual(
    Buffer.from(secretNeedle("short", "0123456789ab").base64, "base64").toString(),
    "012345",
  );
  const data = Buffer.from(
    `${secret}\nTOKEN=${secret.slice(1)}\x00CLAUDE_CODE_OAUTH_TOKEN=${secret}x\n${secret.slice(0, 15)}`,
  );
  assert.strictEqual(countText(data, piece), 2);
});
