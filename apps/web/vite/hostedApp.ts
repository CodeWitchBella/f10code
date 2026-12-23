// oxlint-disable effecttsgo/node-builtin-import -- Vite's build plugin runs before an Effect runtime exists.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";

import { SEALED_FRAME_SCRIPT } from "../src/components/files/sealedFrameScript";

const APP_PATH = "/app";
/** Theme search, and the host its downloads redirect to. */
const OPEN_VSX = ["https://open-vsx.org", "https://openvsx.eclipsecontent.org"];

const scriptHash = (code: string) =>
  `'sha256-${NodeCrypto.createHash("sha256").update(code).digest("base64")}'`;

/**
 * The policy of the hosted app's page. `srcdoc` and `blob:` frames inherit it. `frame-ancestors`
 * doesn't work in a <meta>, so the host sends that as a header.
 */
function hostedContentSecurityPolicy(html: string, ntfyUrl: string): string {
  const inlineScripts = Array.from(
    html.matchAll(/<script>([\s\S]*?)<\/script>/g),
    ([, code = ""]) => code,
  );
  const ntfy = new URL(ntfyUrl).origin;
  return [
    "default-src 'none'",
    `script-src 'self' 'wasm-unsafe-eval' ${[...inlineScripts, SEALED_FRAME_SCRIPT].map(scriptHash).join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' blob: ${[ntfy, ntfy.replace(/^http/, "ws"), ...OPEN_VSX].join(" ")}`,
    // Chats and pull requests embed pictures and videos from anywhere.
    "img-src 'self' blob: data: https:",
    "media-src 'self' blob: https:",
    "font-src 'self' data:",
    "worker-src 'self'",
    "frame-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** Makes the build the hosted app's: it lives under /app and carries its own security policy. */
export function hostedAppPlugin(ntfyUrl: string): Plugin {
  let outDir = "";
  return {
    name: "f10code:hosted-app",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      // After every other plugin's edits: the hashes must match the bytes that ship.
      const index = NodePath.join(outDir, "index.html");
      const html = NodeFS.readFileSync(index, "utf8");
      const charset = '<meta charset="UTF-8" />';
      if (html.split(charset).length !== 2) throw new Error("index.html lost its charset tag");
      const policy = hostedContentSecurityPolicy(html, ntfyUrl);
      NodeFS.writeFileSync(
        index,
        html.replace(
          charset,
          () => `${charset}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
        ),
      );
      const manifest = NodePath.join(outDir, "manifest.webmanifest");
      NodeFS.writeFileSync(
        manifest,
        JSON.stringify({
          ...JSON.parse(NodeFS.readFileSync(manifest, "utf8")),
          id: APP_PATH,
          start_url: APP_PATH,
          scope: APP_PATH,
        }),
      );
    },
  };
}
