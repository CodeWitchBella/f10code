import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { fileChipMenu, fileChipShareSource, resolveFileChipTarget } from "./fileChipMenu";

describe("resolveFileChipTarget", () => {
  it("resolves a workspace-relative link to both paths", () => {
    expect(resolveFileChipTarget("src/app.ts:12", "/repo", true)).toEqual({
      fullPath: "/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });
});

describe("file chips in a VM thread", () => {
  it.each([
    ["src/shot.png", ["copy-full-path", "copy-relative-path", "open-file"]],
    ["/etc/shot.png", ["copy-full-path"]],
    ["~/shot.png", ["copy-full-path"]],
  ])("copies the guest's path and never saves the host's file: %s", (href, actions) => {
    const target = resolveFileChipTarget(href, "/workspace", false, "/home/me")!;
    expect(target.fullPath).toBe(href.startsWith("src") ? `/workspace/${href}` : href);
    expect(fileChipMenu(target, undefined, () => "image").actions.map(({ id }) => id)).toEqual(
      actions,
    );
    expect(fileChipShareSource(target, ThreadId.make("vm"))).toBeNull();
  });
});

describe("file chip downloads", () => {
  const threadId = ThreadId.make("thread-1");

  it.each([
    [
      "/tmp/maria-counter/maria-counter-final.mp4",
      "/tmp/maria-counter/maria-counter-final.mp4",
      "video/mp4",
    ],
  ])("offers a host download for %s", (href, path, mimeType) => {
    const target = resolveFileChipTarget(href, "/repo", true)!;
    expect(fileChipMenu(target).actions).toContainEqual({
      id: "save",
      title: "Save or share",
    });
    expect(fileChipMenu(target, undefined, () => "video").actions).toEqual(
      expect.arrayContaining([
        { id: "save-to-library", title: "Save video" },
        { id: "save", title: "Share" },
      ]),
    );
    expect(fileChipShareSource(target, threadId)).toEqual({
      name: path.split("/").at(-1),
      mimeType,
      resource: { _tag: "media-file", threadId, path },
    });
  });
});
