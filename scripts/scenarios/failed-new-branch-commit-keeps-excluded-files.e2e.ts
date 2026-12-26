import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { shimGit } from "./git-shim.ts";
import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "A failed partial commit on a new branch keeps excluded files out of the retry",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", DRAFT_IN_FOLDER);

    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* run("git", ["config", "user.name", "Scenario"], { cwd: project });
        yield* run("git", ["config", "user.email", "scenario@example.invalid"], { cwd: project });
        yield* fs.writeFileString(`${project}/include.txt`, "Include this change\n");
        yield* fs.writeFileString(`${project}/later.txt`, "Save this change for later\n");
      }),
    );

    await using _rejecting = shimGit(`
      if (args.includes("commit") && !args.includes("--dry-run")) {
        console.error("Commit rejected");
        process.exit(1);
      }
    `);

    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    const openCommit = async () => {
      await screen.getByRole("button", "Git action options").tap();
      await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
      await screen.getByRole("button", "Open later.txt in editor").waitFor();
    };
    const laterFile = screen.getByRole("button", "Open later.txt in editor");
    await openCommit();
    await screen.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("checkbox", "Include later.txt").tap();
    await screen
      .getByRole("button", "Include later.txt")
      .getByText("Excluded", { exact: true })
      .waitFor();
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Commit the first change");
    await screen.getByRole("button", "Commit on new branch", { exact: true }).tap();
    const failure = screen.getByText("Action failed", { exact: true });
    await failure.waitFor();
    await screen
      .getByRole("combobox", /Branch: feature\//)
      .first()
      .waitFor();
    await screen.getByRole("button", "Dismiss notification", { exact: true }).tap();
    await failure.waitFor({ state: "detached" });

    await openCommit();
    await app.screenshot("file-selection-after-failed-commit");
    await expect(laterFile).toHaveText(/Excluded/);
  },
);
