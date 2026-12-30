// oxlint-disable effecttsgo/node-builtin-import -- the guard reads the desktop sources it protects.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";

import {
  resolveLinuxDisableFeaturesSwitch,
  WEBRTC_LOOPBACK_SWITCH,
} from "./DesktopEarlyElectronStartup.ts";
import {
  grantsMainWindowPermission,
  grantsMainWindowPermissionCheck,
} from "../window/mainWindowPermissions.ts";
import { GUEST_WEBRTC_IP_HANDLING_POLICY, restrictGuestWebRtc } from "../preview/guestWebRtc.ts";

const srcDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));

const sources = (dir: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });

// The window's own environment is WebRTC on loopback; without the switch it fails offline (p1 runs).
describe("the window's local WebRTC", () => {
  // mDNS hiding stays on: main-window iframes (MCP apps, HTML renders) must not read raw local IPs.
  it("passes the loopback switch and keeps mDNS hiding on", () => {
    assert.equal(WEBRTC_LOOPBACK_SWITCH, "allow-loopback-in-peer-connection");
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
    assert.notInclude(disabled?.split(",") ?? [], "WebRtcHideLocalIpsWithMdns");
  });

  // Chromium lifts mDNS hiding for a frame whose `media` check passes: the window's top frame must
  // (or loopback is dropped too), its iframes (MCP apps allowed camera or microphone) must not.
  it("passes the `media` check for top frames only", () => {
    assert.isTrue(grantsMainWindowPermissionCheck("media", true));
    assert.isFalse(grantsMainWindowPermissionCheck("media", false));
    assert.isTrue(grantsMainWindowPermissionCheck("clipboard-sanitized-write", false));
    assert.isTrue(grantsMainWindowPermission("media"));
    // DesktopWindow.test.ts checks the window registers it.
    const checkers = sources(srcDir).filter((path) =>
      NodeFS.readFileSync(path, "utf8").includes("setPermissionCheckHandler"),
    );
    assert.deepEqual(checkers.map((path) => NodePath.relative(srcDir, path)).toSorted(), [
      // Agents' HTML pages: refuses every check.
      "preview/AgentPages.ts",
      "preview/BrowserSession.ts",
      "window/DesktopWindow.ts",
    ]);
  });

  // The loopback switch is process-wide: Browser-panel pages must not read local addresses from ICE.
  it("keeps local IPs out of Browser-panel pages and their popups", () => {
    const policies: Array<string> = [];
    restrictGuestWebRtc({
      setWebRTCIPHandlingPolicy: (policy) => {
        policies.push(policy);
      },
    });
    assert.deepEqual(policies, ["default_public_interface_only"]);
    assert.equal(GUEST_WEBRTC_IP_HANDLING_POLICY, "default_public_interface_only");
    const manager = NodeFS.readFileSync(NodePath.join(srcDir, "preview/Manager.ts"), "utf8");
    // Every guest (`prepareWebview`, on did-attach-webview) and every guest popup (`windowCreated`).
    assert.match(manager, /prepareWebview[\s\S]{0,400}restrictGuestWebRtc\(wc\)/);
    assert.match(
      manager,
      /windowCreated = [\s\S]{0,120}restrictGuestWebRtc\(window\.webContents\)/,
    );
  });
});
