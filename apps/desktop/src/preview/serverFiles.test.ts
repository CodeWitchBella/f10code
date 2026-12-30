// oxlint-disable effecttsgo/node-builtin-import -- Plants links and files for the checks to find.
import * as NodeChildProcess from "node:child_process";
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
      ])
        await expect(files.stageUploads([path]), path).rejects.toThrow("doesn't share");
      // Without waiting for the pipe's other end.
      NodeChildProcess.execFileSync("mkfifo", [at("project/pipe")]);
      for (const path of [at("app/data/f10"), at("project/pipe")])
        await expect(files.stageUploads([path]), path).rejects.toThrow("Only single files");
      // As a memory file of main's is, reached by its number.
      const unnamed = await NodeFSP.open(at("project/unnamed"), "w+");
      await NodeFSP.rm(at("project/unnamed"));
      await expect(files.stageUploads([`/proc/self/fd/${unnamed.fd}`])).rejects.toThrow(
        "doesn't share",
      );
      await unnamed.close();
      const huge = await NodeFSP.open(at("app/data/f10/huge"), "w");
      await huge.truncate(4 * 1024 ** 3 + 1);
      await huge.close();
      await expect(files.stageUploads([at("app/data/f10/huge")])).rejects.toThrow("limited");

      // The name can lead elsewhere between the check and the copy.
      await NodeFSP.mkdir(at("project/mine"));
      await NodeFSP.writeFile(at("project/mine/secret"), "mine");
      const swapping = { done: false };
      const swaps = (async () => {
        for (let turn = 0; !swapping.done; turn += 1) {
          const target = turn % 2 === 0 ? "project/mine" : "app/config/f10code";
          await NodeFSP.symlink(at(target), at("project/next"));
          await NodeFSP.rename(at("project/next"), at("project/swapped"));
        }
      })();
      const copies = new Set<string>();
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const result = await files.stageUploads([at("project/swapped/secret")]).catch(() => null);
        if (!result) continue;
        copies.add(await NodeFSP.readFile(result.paths[0]!, "utf8"));
        await files.remove(result.folder);
      }
      swapping.done = true;
      await swaps;
      expect([...copies]).toEqual(["mine"]);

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
