import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { shimGit } from "./git-shim.ts";
import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "Committing on a new branch keeps the starting branch as its base",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", DRAFT_IN_FOLDER);
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    await git("switch", "-c", "terminal-work");
    await git("commit", "--allow-empty", "-m", "Unrelated branch commit");
    await git("switch", "main");

    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(`${project}/README.md`, "A local edit\n"),
      ),
    );
    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Add local notes");

    // Switch in another Git process after the action starts and before it creates the branch.
    await using _switching = shimGit(`
      if (process.cwd() === ${JSON.stringify(project)} && args.includes("branch") &&
          args.includes("--no-column") && args.includes("--format=%(refname:lstrip=2)")) {
        if (git(["switch", "--quiet", "terminal-work"]) !== 0) process.exit(1);
      }
    `);
    await screen.getByRole("button", "Commit on new branch", { exact: true }).tap();
    const success = screen.getByText(/^Committed [0-9a-f]+$/);
    const failure = screen.getByText("Action failed", { exact: true });
    await success.or(failure).first().waitFor();

    const unexpectedBase =
      (await success.isVisible()) &&
      (await git("log", "-1", "--format=%s", "HEAD^")).stdout.trim() === "Unrelated branch commit";
    await app.screenshot("feature-commit-after-switch");
    expect(unexpectedBase).toBe(false);
    // The injected switch must have landed and stopped the action before any branch was made.
    await screen.getByText(/main is no longer checked out/).waitFor();
    expect((await git("branch", "--show-current")).stdout.trim()).toBe("terminal-work");
    expect((await git("branch", "--list", "feature/*")).stdout.trim()).toBe("");
  },
);
