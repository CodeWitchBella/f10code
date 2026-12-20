// oxlint-disable effecttsgo/node-builtin-import -- the guard reads the desktop sources it protects.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";

import {
  resolveLinuxDisableFeaturesSwitch,
  WEBRTC_LOOPBACK_SWITCH,
  WEBRTC_MDNS_FEATURE,
} from "./DesktopEarlyElectronStartup.ts";
import { grantsMainWindowPermission } from "../window/mainWindowPermissions.ts";

const srcDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));

const sources = (dir: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });

// The window's own environment is WebRTC on loopback; without both, it fails offline (p1 runs).
describe("the window's local WebRTC", () => {
  it("passes the loopback switch and turns mDNS hiding off", () => {
    assert.equal(WEBRTC_LOOPBACK_SWITCH, "allow-loopback-in-peer-connection");
    assert.equal(WEBRTC_MDNS_FEATURE, "WebRtcHideLocalIpsWithMdns");
    const preReady = NodeFS.readFileSync(NodePath.join(srcDir, "app/DesktopPreReadyPlatform.ts"));
    assert.include(
      preReady.toString(),
      "appendSwitch(DesktopEarlyElectronStartup.WEBRTC_LOOPBACK_SWITCH)",
    );
    const disabled = resolveLinuxDisableFeaturesSwitch({
      env: {},
      ozonePlatform: "x11",
      enableFeatures: null,
      disableFeatures: "Foo",
      readHyprctlVersionJson: () => "",
    });
    assert.include(disabled?.split(",") ?? [], WEBRTC_MDNS_FEATURE);
  });

  it("never denies the main window `media`", () => {
    assert.isTrue(grantsMainWindowPermission("media"));
    // Only preview pages (their own session) may answer permission checks.
    const checkers = sources(srcDir).filter((path) =>
      NodeFS.readFileSync(path, "utf8").includes("setPermissionCheckHandler"),
    );
    assert.deepEqual(
      checkers.map((path) => NodePath.relative(srcDir, path)),
      ["preview/BrowserSession.ts"],
    );
  });
});
