import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { DRAFT_IN_FOLDER, makeState, runPromise, test, WEB, requireVm } from "./t3.ts";

test(
  "Opening the branch picker offline keeps branches available after reload",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await requireVm();
    await t3.project("local-demo");
    const second = makeState(SECOND_HOME);
    // Read in a readwrite transaction so earlier app writes to the store have committed.
    const topicSaved = () =>
      browser.evaluate(async () => {
        const open = indexedDB.open("t3code:connection-runtime");
        await new Promise((resolve) => (open.onsuccess = resolve));
        const tx = open.result.transaction("vcs-refs", "readwrite");
        const all = tx.objectStore("vcs-refs").getAll();
        await new Promise((resolve) => (tx.oncomplete = resolve));
        open.result.close();
        return all.result.some((value) => String(value).includes('"name":"topic"'));
      });
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      const project = await second.state.project("remote-demo", DRAFT_IN_FOLDER);
      await runPromise(run("git", ["branch", "topic"], { cwd: project }));

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("dialog", { name: "Backend added" }).waitFor();

      await app.open("/");
      await browser.locator("[data-draft-project-trigger]").tap();
      await screen.getByRole("option", /^remote-demo\b/).tap();
      const picker = screen.getByRole("combobox", /^Branch: (From )?main/).first();
      await browser.locator('[aria-label="Branch: main"]:enabled:visible').first().waitFor();
      // Opening the picker asks the remote, then drops the saved refs and reads them again. Without
      // them from here on, a saved branch comes from that last read.
      await browser.evaluate(async () => {
        const open = indexedDB.open("t3code:connection-runtime");
        await new Promise((resolve) => (open.onsuccess = resolve));
        const tx = open.result.transaction("vcs-refs", "readwrite");
        tx.objectStore("vcs-refs").clear();
        await new Promise((resolve) => (tx.oncomplete = resolve));
        open.result.close();
        return null;
      });
      await picker.tap();
      await screen.getByRole("option", "topic", { exact: true }).waitFor();
      await expect.poll(topicSaved).toBe(true);
      await browser.keyboard.press("Escape");

      await server.stop();
      await screen.getByText(/^Scenario is (reconnecting|offline)$/).waitFor();
      await browser.reload();
      await picker.tap();
      await screen.getByRole("option", "topic", { exact: true }).waitFor();
      await browser.keyboard.press("Escape");
      await topicSaved();
      await browser.reload();
      const branchControl = screen.getByRole("combobox", /^Branch:/).first();
      await branchControl.waitFor();

      await app.screenshot("branch-picker-after-reload-with-host-offline");
      await expect(branchControl).toBeEnabled();
      await branchControl.tap();
      await screen.getByRole("option", "topic", { exact: true }).waitFor();
    } finally {
      await server.stop();
    }
  },
);
