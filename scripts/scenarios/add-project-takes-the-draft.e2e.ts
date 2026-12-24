import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB, requireVm } from "./t3.ts";

test(
  "A project added from the draft's project picker takes the draft's prompt with it",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await requireVm();
    const workspace = await t3.project("demo", { "next/README.md": "" });
    await t3.open();

    const composer = screen.getByRole("textbox");
    await composer.fill("Plan the next project");
    // The draft's project picker has no accessible name of its own.
    const projectPicker = browser.locator("[data-draft-project-trigger]");
    await projectPicker.tap();
    await screen.getByRole("option", "Add project").tap();
    await screen.getByText("Local folder").tap();
    await screen.getByRole("combobox").fill(`${workspace}/next`);
    await browser.keyboard.press("Enter");

    await expect(projectPicker).toHaveText("next");
    await app.screenshot("after-add");
    await expect(composer).toContainText("Plan the next project");
    await expect(
      screen.getByRole("button", "Plan the next project, Unsent draft", { exact: false }),
    ).toBeHidden();
    // The fixture removes only the projects it added, and this one would be the next draft's.
    await runPromise(makeState(T3_HOME).cli(["project", "remove", `${workspace}/next`, "--force"]));
  },
);
