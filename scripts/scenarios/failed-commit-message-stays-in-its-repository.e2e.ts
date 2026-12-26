/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { shimGit } from "./git-shim.ts";
import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "A failed commit message stays in the repository it was written for",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, browser, screen }) => {
    const first = await t3.project("first-repository", DRAFT_IN_FOLDER);
    const second = await t3.project("second-repository", DRAFT_IN_FOLDER);

    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* run("git", ["config", "user.name", "Scenario"], { cwd: first });
        yield* run("git", ["config", "user.email", "scenario@example.invalid"], { cwd: first });
        yield* fs.writeFileString(`${first}/first.txt`, "A new change in the first repository\n");
        yield* fs.writeFileString(
          `${second}/second.txt`,
          "A new change in the second repository\n",
        );
      }),
    );

    await using _rejecting = shimGit(`
      if (args.includes("commit") && !args.includes("--dry-run")) {
        console.error("Commit rejected");
        process.exit(1);
      }
    `);

    await browser.setViewport({ width: 1920, height: 1000 });
    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    const projectPicker = browser.locator("[data-draft-project-trigger]");
    const pickProject = async (title: string) => {
      await projectPicker.tap();
      await screen.getByRole("option", title, { exact: true }).tap();
      await projectPicker.filter({ hasText: title }).waitFor();
    };
    await pickProject("first-repository");
    const openCommit = async (file: string) => {
      await screen.getByRole("button", "Git action options").tap();
      await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
      await screen.getByRole("button", `Open ${file} in editor`, { exact: true }).waitFor();
    };
    await openCommit("first.txt");
    await screen
      .getByPlaceholder("Leave empty to auto-generate")
      .fill("Describe the first checkout");
    await screen.getByRole("button", "Commit", { exact: true }).tap();
    await screen.getByText("Action failed", { exact: true }).waitFor();

    // Switch in the running app so the shared draft view stays mounted.
    await pickProject("second-repository");
    await openCommit("second.txt");
    await app.screenshot("commit-message-in-second-repository");
    const message = await browser.evaluate(
      () =>
        "" +
        document.querySelector<HTMLTextAreaElement>(
          'textarea[placeholder="Leave empty to auto-generate"]',
        )?.value,
    );
    expect(message, "The second repository starts with a blank commit message").toBe("");
  },
);
