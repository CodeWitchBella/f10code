import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "An escaped paragraph break does not qualify a live file link",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("file links", {
      "old/a.ts": "export const old = 1;\n",
      "new/a.ts": "export const current = 2;\n",
    });
    // t3.thread starts a replay turn, so wait for its model to be available.
    const thread = await t3.thread({
      project,
      title: "Module entry points",
      messages: ["Example [unfinished label\\\n\n](./old/a.ts)\n\nOpen [a.ts](./new/a.ts)."],
    });
    await t3.open(thread);
    await screen.getByRole("button", /^Agent Example/).tap();
    const link = screen.getByRole("button", /^File options for a\.ts/);
    await link.waitFor();
    await app.screenshot("file-link-after-escaped-paragraph-break");
    await expect.poll(() => link.textContent()).toBe("a.ts");
  },
);
