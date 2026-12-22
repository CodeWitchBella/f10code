import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A replayed turn streams a reply, shows its tool calls, and finishes",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { "src/math.ts": "export const sum = 1 + 1;\n" });
    const thread = await t3.thread({
      project,
      title: "Tour",
      messages: ["Show me around"],
      model: "showcase",
      vm: true,
    });
    await t3.open(thread);
    const lastText = screen.getByText("This turn is a replay.", { exact: false });
    await expect(lastText).toHaveCount(1, { timeout: 60_000 });

    await screen.getByRole("textbox").fill("Give me a short tour");
    await screen.getByRole("textbox").press("Enter");
    const stop = screen.getByRole("button", "Stop generation");
    // The first turn's work is folded, so this is the running turn's.
    await expect(screen.getByText("First a look at what is here.").last()).toBeVisible();
    await expect(stop).toBeVisible();
    await app.screenshot("streaming");

    await expect(lastText).toHaveCount(2);
    await expect(stop).toBeHidden();
    await expect(screen.getByText("Give me a short tour").first()).toBeVisible();
    await app.screenshot("finished");
  },
);
