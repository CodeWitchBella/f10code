// oxlint-disable effecttsgo/node-builtin-import -- enables Node's module compile cache at process start, before any Effect runtime exists
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DESKTOP_USER_DATA_NAME } from "@t3tools/shared/distribution";
import { enableRuntimeCompileCache } from "../../../scripts/lib/compile-cache.ts";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// Linux /tmp is shared; macOS and Windows temp dirs are per user.
// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    // The cache is code, so in the Flatpak it stays in Electron's user data, out of the fenced
    // server's reach. That server is a single executable and never loads this file.
    const cacheRoot =
      process.env.FLATPAK_ID && process.env.XDG_CONFIG_HOME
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
      enableRuntimeCompileCache(directory);
    }
  }
} catch {}
