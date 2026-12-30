import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "Changes updates its breakdown when an edit moves from code to docs",
  {
    ...WEB,
    skip: "new threads no longer show the project folder's changes; see vm-fork/hidden.md",
  },
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { ...DRAFT_IN_FOLDER, "app.ts": "export {};\n" });
    const write = (file: string, contents: string) =>
      runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(`${project}/${file}`, contents),
        ),
      );
    await write("app.ts", "export {};\n// Changed\n");
    await t3.open("/", { threadDetailsItems: { gitActions: true } });

    const changes = screen.getByRole("button", /^Changes\b/);
    const changesLabel = changes.getByText("Changes", { exact: true });
    const breakdown = browser.locator('[data-slot="tooltip-popup"]');
    await changes.getByText("+1", { exact: true }).waitFor();
    await changesLabel.hover({ timeout: 15_000 });
    await breakdown.getByText(/^Code\b/).waitFor();

    // Plain writes, not `git restore`: an index change could publish a clean status in between.
    await write("app.ts", "export {};\n");
    await write("README.md", "Updated documentation\n");
    // The user comes back from the editor that made the edits, which reads the status again.
    await browser.evaluate(() => window.dispatchEvent(new Event("focus")));

    await changesLabel.hover({ timeout: 15_000 });
    await breakdown.getByText(/^Total\b/).waitFor();
    // The row's counts stay the same, so only the breakdown shows that the new status is in.
    await expect(breakdown.getByText(/^Docs\b/)).toBeVisible({ timeout: 30_000 });
    await app.screenshot("changes-after-replacing-file-edit");
    await expect(breakdown.getByText(/^Code\b/)).toBeHidden();
  },
);
