import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const CHAPTERS = String.raw`{\rtf1\ansi\pard Introduction\par
{\pagebb Chapter opening\par}
Closing note\par}`;

test(
  "An RTF page break stays inside the paragraph formatting group",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    await t3.open();
    await t3.previewAttachment("chapters.rtf", CHAPTERS);

    const document = browser.frameLocator('iframe[title^="chapters.rtf"]');
    const body = document.locator("body");
    await body.getByText("Introduction").waitFor({ timeout: 120_000 });
    await screen.getByRole("button", "Next page", { exact: true }).tap();
    await body.getByText("Chapter opening", { exact: false }).waitFor();
    await app.screenshot("second-page-of-chapters");
    await expect(body).toHaveText("Chapter opening Closing note");
  },
);
