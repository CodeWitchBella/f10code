import { assert, it } from "@effect/vitest";

import { countNeedles, needleFor } from "./guest-probe.ts";

it("finds a secret by its needle at any offset, and only the exact value", () => {
  const secret = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";
  const near = "sk-test-0123456789abcdefghijklmnopqrstuvwxyZ";
  const data = Buffer.from(
    `${secret}\nTOKEN=${near}\x00CLAUDE_CODE_OAUTH_TOKEN=${secret}x\n${secret.slice(1)}`,
  );
  const hits = countNeedles(data, [
    needleFor("secret", secret),
    needleFor("other length", "a-different-secret-value"),
  ]);
  assert.deepStrictEqual(Object.fromEntries(hits), { secret: 2, "other length": 0 });
});
