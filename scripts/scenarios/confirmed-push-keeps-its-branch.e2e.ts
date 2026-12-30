import { expect } from "e2e";

import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "Confirming a push to main does not push a different checkout",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", DRAFT_IN_FOLDER);
    const remote = `${project}/../remote.git`;
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    const commit = (subject: string) =>
      git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        subject,
      );
    await git("init", "--bare", "--quiet", "--initial-branch=main", remote);
    await git("remote", "add", "origin", remote);
    await git("push", "--quiet", "-u", "origin", "main");
    await git("remote", "set-head", "origin", "main");
    await git("branch", "feature");
    await git("push", "--quiet", "-u", "origin", "feature");
    await git("switch", "--quiet", "feature");
    await commit("Feature work");
    await git("switch", "--quiet", "main");
    await commit("Main work");

    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Push", { exact: true }).tap();
    const confirm = screen.getByRole("button", "Push to main", { exact: true });
    await confirm.waitFor();

    const remoteTip = async (branch: string) =>
      (await git("--git-dir", remote, "rev-parse", branch)).stdout.trim();
    const remoteMainBefore = await remoteTip("main");
    const remoteFeatureBefore = await remoteTip("feature");

    await git("switch", "--quiet", "feature");
    await confirm.tap();
    await screen.getByText(/^Pushed to |^Action failed$/).waitFor();
    await app.screenshot("push-after-checkout");
    const remoteFeature = (
      await git("--git-dir", remote, "log", "-1", "--format=%s", "feature")
    ).stdout.trim();
    expect(remoteFeature).toBe("Initial commit");
    expect(await remoteTip("feature")).toBe(remoteFeatureBefore);
    expect(await remoteTip("main")).toBe(remoteMainBefore);
    await screen.getByText(/main is no longer checked out/).waitFor();
  },
);
