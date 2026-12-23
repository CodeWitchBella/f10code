import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A long Markdown preview resolves a reference after an unclosed fence in a list item",
  WEB,
  async ({ t3, app, screen }) => {
    const markdown =
      "[Release notes][release]\n\n" +
      "Background for this release. ".repeat(180) +
      "\n\n## Appendix\n\n1. Example\n   ```text\n   sample\n[release]: https://example.com/releases\n";
    const project = await t3.project("documentation", { "release.md": markdown });
    const thread = await t3.thread({ project, title: "Read a file", messages: ["Start"] });
    await t3.open(thread);
    await screen.getByTestId("composer-editor").waitFor();
    await t3.openFile("release.md");
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByText("Background for this release.", { exact: false }).waitFor();
    await app.screenshot("list-fence-reference");
    expect(await screen.getByRole("link", "Release notes").count()).toBe(1);
  },
);
