import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const CHAPTERS = String.raw`{\rtf1\ansi\pard Introduction\par
{\pagebb}Chapter opening\par
Closing note\par}`;

test(
  "An empty RTF formatting group does not start another page",
  WEB,
  async ({ t3, app, browser }) => {
    await t3.project("demo");
    await t3.open();
    await t3.previewAttachment("chapters.rtf", CHAPTERS);

    const document = browser.frameLocator('iframe[title^="chapters.rtf"]');
    const body = document.locator("body");
    await body.getByText("Introduction", { exact: false }).waitFor({ timeout: 120_000 });
    await app.screenshot("chapters-with-empty-formatting-group");
    await expect(body).toHaveText("Introduction Chapter opening Closing note");
  },
);
