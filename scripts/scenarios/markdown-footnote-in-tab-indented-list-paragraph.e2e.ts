import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A long Markdown preview resolves a footnote in a tab-indented list paragraph",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const markdown = [
      "See the source[^source].",
      "",
      "Background paragraph. ".repeat(220),
      "",
      "## Sources",
      "",
      "10. Source details",
      "",
      "\t[^source]: Numbered source note.",
      "",
    ].join("\n");
    const project = await t3.project("documentation", { "sources.md": markdown });
    const thread = await t3.thread({
      project,
      title: "Source notes",
      messages: ["Start"],
    });
    await t3.open(thread);
    await t3.openFile("sources.md");
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByText("Background paragraph.", { exact: false }).waitFor();
    await app.screenshot("tab-indented-footnote");
    expect(await browser.locator("a[data-footnote-ref]").count()).toBe(1);
    await expect(browser.locator("section[data-footnotes]")).toContainText("Numbered source note.");
  },
);
