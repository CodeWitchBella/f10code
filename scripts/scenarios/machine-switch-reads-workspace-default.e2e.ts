import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { addSshRemote, SSH_ORIGIN } from "./ssh-remote.ts";
import { DRAFT_IN_FOLDER, makeState, test, WEB, requireVm } from "./t3.ts";

test(
  "The first switch to another machine uses that checkout's project file workspace default",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await requireVm();
    await addSshRemote(await t3.project("demo", { ...SSH_ORIGIN, ...DRAFT_IN_FOLDER }));
    const second = makeState(SECOND_HOME);
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      const remoteProject = await second.state.project("demo", {
        ...SSH_ORIGIN,
        "t3.json": JSON.stringify({ defaultThreadEnvMode: "worktree" }),
      });
      await addSshRemote(remoteProject);

      await t3.open();
      const workspace = screen.getByRole("combobox", "Workspace", { exact: true });
      await workspace.getByText("Existing branch").waitFor();
      await screen.getByRole("combobox", "Branch: main", { exact: true }).first().waitFor();
      await screen.getByRole("textbox").fill("Plan the next change");
      const draftPath = new URL(await browser.url()).pathname;

      await app.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });
      await app.open(draftPath);

      const runOn = screen.getByRole("combobox", "Run on", { exact: true });
      await runOn.tap();
      // Both servers use the scenario label. The primary machine is listed first.
      const remote = screen.getByRole("option", "Scenario", { exact: true }).nth(1);
      await remote.tap();
      await expect(workspace).toHaveText("New branch");
      await app.screenshot("workspace-after-first-machine-switch");
    } finally {
      await server.stop();
    }
  },
);
