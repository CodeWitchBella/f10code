import { expect } from "e2e";

import { test, WEB, requireVm } from "./t3.ts";

test("A new thread title does not split a joined emoji", WEB, async ({ t3, app, screen }) => {
  await requireVm();
  await t3.project("demo");
  await t3.open();

  const prefix = "Please review the changes we made in this module";
  const composer = screen.getByRole("textbox");
  await composer.fill(`${prefix} 👩‍💻 before publishing the release notes`);
  // A new VM needs its base branch, so a message sent before the branch is known is refused.
  await screen
    .getByRole("combobox", /^Branch: From main\b/)
    .first()
    .waitFor();
  await composer.press("Enter");

  const title = screen.getByRole("heading", new RegExp(`^${prefix}`));
  await title.waitFor();
  await app.screenshot("first-message-title");
  expect(await title.textContent()).toMatch(new RegExp(`^${prefix}(?: 👩‍💻)?\\.\\.\\.$`));
});
