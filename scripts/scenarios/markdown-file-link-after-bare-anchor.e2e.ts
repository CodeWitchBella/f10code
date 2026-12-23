import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A file path after nested HTML links is clickable in rendered Markdown",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", {
      "checklist.ts": "export const ready = true;\n",
      // The VM keeps the project in /workspace.
      "review.md":
        'See <a href="https://example.com/outer">outer <a><a href="https://example.com/inner">inner</a> /workspace/checklist.ts',
    });
    const thread = await t3.thread({ project, title: "Review checklist", messages: ["Start"] });
    await t3.open(thread);
    await t3.openFile("review.md");
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByRole("link", "inner", { exact: true }).waitFor();
    await app.screenshot("path-after-html-links");
    expect(
      await screen.getByRole("button", "File options for checklist.ts", { exact: true }).count(),
    ).toBe(1);
  },
);
