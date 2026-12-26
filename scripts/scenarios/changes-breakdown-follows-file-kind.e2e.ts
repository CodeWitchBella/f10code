import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "Changes updates its breakdown when an edit moves from code to docs",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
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
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
    const commit = screen.getByRole("dialog", "Commit changes");
    await commit.getByRole("button", "Open README.md in editor").waitFor();
    await commit.getByRole("button", "Cancel", { exact: true }).tap();
    await commit.waitFor({ state: "hidden" });

    await changesLabel.hover({ timeout: 15_000 });
    await breakdown.getByText(/^Total\b/).waitFor();
    await app.screenshot("changes-after-replacing-file-edit");
    await expect(breakdown.getByText(/^Docs\b/)).toBeVisible();
    await expect(breakdown.getByText(/^Code\b/)).toBeHidden();
  },
);
