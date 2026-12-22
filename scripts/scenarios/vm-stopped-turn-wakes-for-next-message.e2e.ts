import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A VM thread stopped mid-turn hibernates and wakes for its next message",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Long work",
      messages: ["Show me around"],
      model: "showcase",
      vm: true,
    });
    await t3.open(thread);
    const lastText = screen.getByText("This turn is a replay.", { exact: false });
    const composer = screen.getByRole("textbox");
    const stop = screen.getByRole("button", "Stop generation");

    await composer.waitFor({ timeout: 60_000 });
    await composer.fill("Show me again");
    await composer.press("Enter");
    await stop.tap();
    await expect(stop).toBeHidden();
    await app.screenshot("stopped");
    await expect(lastText).toHaveCount(1);

    await screen.getByText("VM · Hibernated").first().waitFor({ timeout: 90_000 });
    await app.screenshot("hibernated");

    await composer.fill("And once more");
    await composer.press("Enter");
    await expect(lastText).toHaveCount(2, { timeout: 60_000 });
    await expect(stop).toBeHidden();
    await app.screenshot("woken");
  },
);
