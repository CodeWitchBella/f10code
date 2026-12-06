import { assert, it } from "@effect/vitest";

import { readFrame } from "./vm-prove.ts";

it("reads a probe's framed result from terminal output, never from the echoed command", () => {
  const echoed = "node /tmp/t3-vm-prove.ts connect 5f1c /tmp/t3-vm-prove-5f1c.json\r\n";
  const result = Buffer.from(JSON.stringify({ tcp: ["timeout"] })).toString("base64");
  assert.isUndefined(readFrame(echoed, "5f1c", "connect"));
  assert.isUndefined(
    readFrame(`${echoed}\r\n5f1c:connect:${result.slice(0, 9)}`, "5f1c", "connect"),
  );
  assert.deepStrictEqual(
    readFrame(
      `${echoed}\r\n5f1c:connect:${result}:END\r\nagent@t3-vm:/workspace$ `,
      "5f1c",
      "connect",
    ),
    { tcp: ["timeout"] },
  );
});
