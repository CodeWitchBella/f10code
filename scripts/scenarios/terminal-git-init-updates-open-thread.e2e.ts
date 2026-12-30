import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB, requireVm } from "./t3.ts";

test(
  "An open thread detects a Git repository initialized in the terminal",
  WEB,
  async ({ t3, app, screen }) => {
    await requireVm();
    const project = await runPromise(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectory({ prefix: "scenario-git-init-" })),
      ),
    );
    try {
      const added = await runPromise(
        makeState(T3_HOME).cli(["project", "add", project, "--title", "demo"]),
      );
      const projectId = /Added project (\S+) /.exec(added.stdout)?.[1];
      if (!projectId) throw new Error("The fixture project was not added.");
      t3.trackProject(projectId);
      await t3.open("/", { threadDetailsItems: { gitActions: true } });
      await screen.getByRole("button", "New thread in demo", { exact: true }).first().tap();
      const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
      if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
      const noRepository = screen.getByRole(
        "button",
        "VM threads need the project folder to be a Git repository.",
        { exact: true },
      );
      await noRepository.waitFor();

      const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
      await git("init", "--initial-branch=main");
      // Initialization alone must reach the thread; the commit and switch below change only `.git`.
      await app.screenshot("after-initializing-git-in-terminal");
      await expect(noRepository).toBeHidden();

      await git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Initial commit",
      );
      await git("switch", "-c", "topic");

      await app.screenshot("after-switching-branch-in-terminal");
      // The composer and thread details each show the branch.
      await expect(screen.getByRole("combobox", /^Branch: From topic\b/).first()).toBeVisible();
    } finally {
      await runPromise(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.remove(project, { recursive: true, force: true })),
        ),
      );
    }
  },
);
