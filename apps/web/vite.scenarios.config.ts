import { defineConfig, mergeConfig } from "vite-plus";

import { directConnectionsOnPlugin } from "./vite/directConnectionsOn";
import baseConfig from "./vite.config";

/** The dev server scenarios run against; see `directConnectionsOnPlugin`. */
export default defineConfig((env) =>
  mergeConfig(baseConfig(env), { plugins: [directConnectionsOnPlugin()] }),
);
