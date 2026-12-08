// @effect-diagnostics nodeBuiltinImport:off - Vite's build plugin runs before an Effect runtime exists.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { UPSTREAM_PRODUCT_NAME, withProductName } from "@t3tools/shared/distribution";
import type { Plugin } from "vite-plus";

const MANIFEST = "manifest.webmanifest";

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
    transform(code, id) {
      if (id.includes("/node_modules/") || !code.includes(UPSTREAM_PRODUCT_NAME)) return null;
      // Replacements stay within a line, so the original mappings are close enough.
      return { code: withProductName(code), map: null };
    },
    transformIndexHtml: (html) => withProductName(html),
    closeBundle() {
      const manifest = NodePath.join(outDir, MANIFEST);
      if (!NodeFS.existsSync(manifest)) return;
      NodeFS.writeFileSync(manifest, withProductName(NodeFS.readFileSync(manifest, "utf8")));
    },
  };
}
