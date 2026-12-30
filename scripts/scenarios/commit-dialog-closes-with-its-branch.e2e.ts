import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, runPromise, test, WEB } from "./t3.ts";

test(
  "The commit dialog closes when its folder changes branch",
  {
    ...WEB,
    skip: "new threads no longer offer the project folder's commit and push; see vm-fork/hidden.md",
  },
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", DRAFT_IN_FOLDER);
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        Effect.all([
          fs.writeFileString(`${project}/include.txt`, "Include this change\n"),
          fs.writeFileString(`${project}/later.txt`, "Save this change for later\n"),
        ]),
      ),
    );

    await t3.open("/", { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
    await screen.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("checkbox", "Include later.txt").tap();
    await screen
      .getByRole("button", "Include later.txt")
      .getByText("Excluded", { exact: true })
      .waitFor();

    await runPromise(run("git", ["switch", "--quiet", "-c", "other"], { cwd: project }));
    // Left open, it would move to the new branch with every file ticked again.
    await screen.getByRole("dialog").waitFor({ state: "detached" });
    await app.screenshot("after-branch-change");
  },
);
