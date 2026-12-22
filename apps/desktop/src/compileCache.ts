// oxlint-disable effecttsgo/node-builtin-import -- enables Node's module compile cache at process start, before any Effect runtime exists
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DESKTOP_USER_DATA_NAME } from "@t3tools/shared/distribution";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// Linux /tmp is shared; macOS and Windows temp dirs are per user.
// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    // The compile cache is executable bytecode. In the Flatpak the fenced server can write the
    // shared cache dir, so Electron's own cache must live in its user data (`$XDG_CONFIG_HOME/
    // f10code`), which the fence hides from the server. The server (RUN_AS_NODE) keeps the shared
    // cache, which is its own under the fence.
    const isElectronMain = process.env.ELECTRON_RUN_AS_NODE !== "1";
    const cacheRoot =
      process.env.FLATPAK_ID && process.env.XDG_CONFIG_HOME && isElectronMain
        ? NodePath.join(process.env.XDG_CONFIG_HOME, DESKTOP_USER_DATA_NAME)
        : // oxlint-disable-next-line t3code/no-global-process-runtime -- Loads before any Effect runtime.
          process.platform === "linux"
          ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
          : NodeOS.tmpdir();
    const directory = NodePath.join(cacheRoot, "t3code", "compile-cache");
    const prepared =
      process.env.ELECTRON_RUN_AS_NODE === "1" &&
      enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      NodeModule.enableCompileCache(directory);
    }
  }
} catch {}
