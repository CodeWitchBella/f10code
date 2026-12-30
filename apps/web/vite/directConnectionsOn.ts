import * as NodeURL from "node:url";

import type { Plugin } from "vite-plus";

const ON = NodeURL.fileURLToPath(
  new URL("../../../packages/client-runtime/testkit/directConnectionsOn.ts", import.meta.url),
);

/** Lets scenarios pair a second plain server. `apply` keeps it out of every build. */
export const directConnectionsOnPlugin = (): Plugin => ({
  name: "f10:direct-connections-on",
  apply: "serve",
  enforce: "pre",
  resolveId: (source) => (source.endsWith("/directConnectionsSwitch.ts") ? ON : null),
});
