// oxlint-disable effecttsgo/node-builtin-import -- Plants links and files for the checks to find.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { createServerFiles } from "./serverFiles.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Picks where the test runs, outside Effect.
it.runIf(NodeOS.platform() === "linux")(
  "gives a page and the server only files the sandboxed server could reach itself",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-server-files-"));
    try {
      const at = (...parts: ReadonlyArray<string>) => NodePath.join(root, ...parts);
      for (const dir of ["app/config/f10code", "app/data/f10", "project"])
        await NodeFSP.mkdir(at(dir), { recursive: true });
      await NodeFSP.writeFile(at("app/config/f10code/secret"), "secret");
      await NodeFSP.writeFile(at("app/data/f10/mine.txt"), "mine");
      await NodeFSP.writeFile(at("project/photo.png"), "photo");
      await NodeFSP.symlink(at("app/config/f10code/secret"), at("app/data/f10/link"));
      const files = createServerFiles({
        stagingDirectory: at("app/config/f10code/preview-files"),
        privateDirectories: [at("app"), at("app/config/f10code")],
        sharedDirectories: [at("app/data/f10")],
      });

      const staged = await files.stageUploads([
        at("app/data/f10/mine.txt"),
        at("project/photo.png"),
      ]);
      expect(staged.paths.map((path) => NodePath.basename(path))).toEqual([
        "mine.txt",
        "photo.png",
      ]);
      await NodeFSP.writeFile(at("app/data/f10/mine.txt"), "changed");
      expect(await NodeFSP.readFile(staged.paths[0]!, "utf8")).toBe("mine");
      for (const path of [
        at("app/config/f10code/secret"),
        at("app/data/f10/link"),
        `/proc/self/root${at("app/config/f10code/secret")}`,
        "/proc/self/environ",
        at("app/data/f10"),
      ])
        await expect(files.stageUploads([path]), path).rejects.toThrow();

      const saved = files.downloadPath();
      await NodeFSP.writeFile(saved, "download");
      await files.deliver(saved, at("app/data/f10"), "guid");
      expect(await NodeFSP.readFile(at("app/data/f10/guid"), "utf8")).toBe("download");
      await NodeFSP.symlink(at("app/config/f10code"), at("app/data/f10/out"));
      await expect(files.deliver(saved, at("app/data/f10/out"), "guid")).rejects.toThrow();
      await expect(files.deliver(saved, at("project"), "guid")).rejects.toThrow();
      await NodeFSP.symlink(at("app/config/f10code/secret"), at("app/data/f10/waiting"));
      await expect(files.deliver(saved, at("app/data/f10"), "waiting")).rejects.toThrow();
      expect(await NodeFSP.readFile(at("app/config/f10code/secret"), "utf8")).toBe("secret");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
