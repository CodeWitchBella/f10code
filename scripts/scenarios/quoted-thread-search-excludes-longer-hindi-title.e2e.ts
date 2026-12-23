import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Quoted thread search excludes title words with a following Hindi vowel sign",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");

    const longer = "Open किताबें";
    await t3.thread({ project, title: longer, messages: ["Start"] });
    const thread = await t3.thread({ project, title: "Open किताब", messages: ["Start"] });
    await t3.open(thread);

    await screen.getByRole("combobox", "Search threads").fill('"open किताब"');
    const results = screen.getByRole("listbox", "Thread search results");
    await results.getByText("Open किताब", { exact: true }).waitFor();
    await app.screenshot("quoted-hindi-title-results");
    await expect(results.getByText(longer, { exact: true })).toHaveCount(0);
  },
);
