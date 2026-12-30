import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./t3.ts";

test(
  "An ODT preview keeps a list's uppercase Roman numeral markers",
  WEB,
  async ({ t3, app, browser }) => {
    const document = await new JSZip()
      .file("mimetype", "application/vnd.oasis.opendocument.text", { compression: "STORE" })
      .file(
        "content.xml",
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
          xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
          xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3">
          <office:automatic-styles><text:list-style style:name="Roman">
            <text:list-level-style-number text:level="1" style:num-format="I" style:num-suffix="."/>
          </text:list-style></office:automatic-styles>
          <office:body><office:text><text:list text:style-name="Roman">
            <text:list-item><text:p>Prepare the site</text:p></text:list-item>
            <text:list-item><text:p>Inspect the result</text:p></text:list-item>
          </text:list></office:text></office:body>
        </office:document-content>`,
      )
      .generateAsync({ type: "uint8array" });
    await t3.project("demo");
    await t3.open();
    await t3.previewAttachment("procedure.odt", document);

    const page = browser.frameLocator('iframe[title^="procedure.odt"]');
    await page.getByText("Prepare the site").waitFor({ timeout: 120_000 });
    await app.screenshot("procedure-list");
    await expect(page.locator('ol[type="I"]')).toHaveCount(1);
  },
);
