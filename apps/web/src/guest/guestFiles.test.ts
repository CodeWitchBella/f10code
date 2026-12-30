import { expect, it } from "vite-plus/test";

import { makeGuestMedia } from "./guestFiles";

it("shows only pictures from the owner's computer, and never as a page of this origin", async () => {
  using media = Object.assign(
    makeGuestMedia({
      request: async (path) =>
        new Response("<script>alert(1)</script>", {
          headers: { "content-type": path.slice("/api/guest/".length) },
        }),
    }),
    {
      [Symbol.dispose]() {
        media.dispose();
      },
    },
  );
  const typeShown = async (type: string) => {
    const { url } = media.acquire(`/api/guest/${type}`);
    return (await (await fetch(await url)).blob()).type;
  };
  expect(await typeShown("text/html")).toBe("application/octet-stream");
  expect(await typeShown("application/xhtml+xml")).toBe("application/octet-stream");
  expect(await typeShown("image/png")).toBe("image/png");
  await expect(media.acquire("/api/guest/image/svg+xml").url).resolves.toMatch(/^data:/);
});
