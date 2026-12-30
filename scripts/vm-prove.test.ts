import { assert, it } from "@effect/vitest";

import { exitCodeOf, readFrame, withMissing } from "./vm-prove.ts";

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

it("fails a strict run for a check that was skipped or never ran, and lets only a run that probed nothing be tried again", () => {
  const all = withMissing([]);
  assert.isTrue(all.length > 0 && all.every(({ status }) => status === "missing"));
  const code = (
    statuses: ReadonlyArray<"pass" | "fail" | "skip" | "missing">,
    stopped = false,
    probing = true,
  ) =>
    [false, true].map((strict) =>
      exitCodeOf(
        statuses.map((status) => ({ status })),
        { strict, stopped, probing },
      ),
    );
  assert.deepStrictEqual(code(["pass"]), [0, 0]);
  assert.deepStrictEqual(code(["pass", "skip"]), [0, 1]);
  assert.deepStrictEqual(code(["pass", "missing"]), [0, 1]);
  assert.deepStrictEqual(code(["missing"], true, false), [2, 2]);
  assert.deepStrictEqual(code(["pass", "missing"], true), [1, 1]);
  assert.deepStrictEqual(code(["fail", "missing"], true), [1, 1]);
});
