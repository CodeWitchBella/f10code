// oxlint-disable effecttsgo/node-builtin-import -- the plain Node harness scripts build Metro's environment with it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Environment for a harness's Metro that lets its app pair the harness's plain server directly.
 * The config refuses release bundles, where harnesses can't pair. Empty for a checkout from before
 * direct connections went off.
 */
export function harnessMetroEnv(mobileRoot: string): Record<string, string> {
  const config = NodePath.join(mobileRoot, "metro.harness.config.js");
  return NodeFS.existsSync(config) ? { EXPO_OVERRIDE_METRO_CONFIG: config } : {};
}
