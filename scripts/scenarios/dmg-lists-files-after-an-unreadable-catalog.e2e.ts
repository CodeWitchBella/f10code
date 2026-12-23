import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPromise, test, WEB } from "./t3.ts";

async function diskImage() {
  return runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* path.fromFileUrl(
        new URL(
          "../../apps/web/test/fixtures/disk-images/unreadable-first-catalog.dmg",
          import.meta.url,
        ),
      );
      return Buffer.from(yield* fs.readFile(fixture));
    }),
  );
}

test(
  "A disk image preview still opens a readable volume after an unreadable catalog",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    await t3.open();
    await t3.previewAttachment("installer.dmg", await diskImage());
    const result = screen.getByText(/^(Demo\.app|This disk image is damaged\.)$/);
    await result.waitFor({ timeout: 120_000 });
    try {
      expect(await result.textContent()).toBe("Demo.app");
    } finally {
      await app.screenshot("disk-image-with-unreadable-first-catalog");
    }
  },
);
