// oxlint-disable effecttsgo/node-builtin-import -- Vite's build plugin runs before an Effect runtime exists.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { mentionsUpstream, withProductName } from "@t3tools/shared/distribution";
import type { Plugin } from "vite-plus";

const MANIFEST = "manifest.webmanifest";

/** Renames upstream's product and command in a built bundle's own modules. */
export const productNameTransform = {
  name: "f10code:product-name",
  transform(code: string, id: string) {
    // distribution.ts names upstream on purpose.
    if (id.includes("/node_modules/") || id.endsWith("/distribution.ts")) return null;
    if (!mentionsUpstream(code)) return null;
    // Replacements stay within a line, so the original mappings are close enough.
    return { code: withProductName(code), map: null };
  },
};

/**
 * Renames upstream's product in the built web client. It runs after the GT compiler has keyed
 * each message by a hash of upstream's English, so translations still match. Dev servers skip it:
 * their GT runtime hashes the text it sees.
 */
export function productNamePlugin(): Plugin {
  let outDir = "";
  return {
    name: "f10code:product-name",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    transform: productNameTransform.transform,
    transformIndexHtml: (html) => withProductName(html),
    closeBundle() {
      const manifest = NodePath.join(outDir, MANIFEST);
      if (!NodeFS.existsSync(manifest)) return;
      NodeFS.writeFileSync(manifest, withProductName(NodeFS.readFileSync(manifest, "utf8")));
    },
  };
}
