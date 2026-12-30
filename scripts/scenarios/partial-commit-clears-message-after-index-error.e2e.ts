import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { shimGit } from "./git-shim.ts";
import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "An index error after recording a commit does not reuse its message",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", DRAFT_IN_FOLDER);
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${project}/first.txt`, "Include now\n");
        yield* fs.writeFileString(`${project}/later.txt`, "Include later\n");
      }),
    );

    // Hold the real index after Git has recorded the commit, before T3 syncs the selected paths.
    await using _hold = shimGit(`
      if (args.includes("commit") && !args.includes("--dry-run")) {
        const status = git(args);
        if (status === 0) writeFileSync(${JSON.stringify(`${project}/.git/index.lock`)}, "");
        process.exit(status);
      }
    `);

    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    const openCommit = async () => {
      await screen.getByRole("button", "Git action options").tap();
      await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
      await screen.getByRole("button", "Open later.txt in editor").waitFor();
    };
    await openCommit();
    await screen.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("checkbox", "Include later.txt").tap();
    const message = screen.getByPlaceholder("Leave empty to auto-generate");
    await message.fill("Commit the first file");
    await screen.getByRole("button", "Commit", { exact: true }).tap();
    await screen.getByText(/^Committed [0-9a-f]+$|^Action failed$/).waitFor();
    const failure = screen.getByRole("dialog", "Action failed", { exact: true });
    if (await failure.isVisible()) {
      await failure.getByRole("button", "Dismiss notification", { exact: true }).tap();
      await failure.waitFor({ state: "detached" });
    }
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.remove(`${project}/.git/index.lock`, { force: true }),
      ),
    );
    if ((await git("log", "-1", "--format=%s")).stdout.trim() !== "Commit the first file") {
      throw new Error("Git did not record the first commit");
    }
    await openCommit();
    await app.screenshot("message-after-commit-with-index-error");
    expect(await message.inputValue()).toBe("");
  },
);
