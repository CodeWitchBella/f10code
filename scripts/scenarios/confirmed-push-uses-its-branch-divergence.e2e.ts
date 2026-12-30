import { expect } from "e2e";

import { shimGit } from "./git-shim.ts";
import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "A confirmed push checks for commits on the branch it names",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", DRAFT_IN_FOLDER);
    const remote = `${project}/../remote.git`;
    const realGit = (await runPromise(run("sh", ["-c", "command -v git"]))).stdout.trim();
    const git = async (...args: string[]) =>
      (await runPromise(run(realGit, args, { cwd: project }))).stdout.trim();
    await git("init", "--bare", "--initial-branch=main", remote);
    await git("remote", "add", "origin", remote);
    await git("push", "-u", "origin", "main");
    await git("remote", "set-head", "origin", "main");
    await git("switch", "-c", "feature");
    await git("push", "-u", "origin", "feature");
    await git("switch", "main");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Main work",
    );

    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Push", { exact: true }).tap();
    const confirm = screen.getByRole("button", "Push to main", { exact: true });
    await confirm.waitFor();

    // Keep the checkout as main until the push has read its name and is about to count commits.
    await using _switching = shimGit(`
      if (process.cwd() === ${JSON.stringify(project)} && args.includes("--left-right")) {
        git(["switch", "--quiet", "feature"]);
      }
    `);
    await confirm.tap();
    // The Git actions leave with the checkout, so read the push's result from its remote.
    const refused = screen.getByText(/main is no longer checked out/);
    const pushed = () => git("--git-dir", remote, "log", "-1", "--format=%s", "main");
    await expect
      .poll(async () => (await refused.isVisible()) || (await pushed()) === "Main work")
      .toBe(true);
    await app.screenshot("push-after-checkout-moves-during-branch-status");
    expect(await git("branch", "--show-current")).toBe("feature");
  },
);
