// oxlint-disable effecttsgo/node-builtin-import -- tests use POSIX path joining to match the Linux startup boundary.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  restoreEarlyLinuxDeviceScaleFactor,
  resolveEarlyLinuxPasswordStorePreference,
  resolveEnableFeaturesSwitch,
  resolveLinuxDisableFeaturesSwitch,
} from "./DesktopEarlyElectronStartup.ts";

describe("DesktopEarlyElectronStartup", () => {
  const joinPath = NodePath.posix.join;

  it("reads the persisted linux password-store preference before Electron is ready", () => {
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: { T3CODE_HOME: "/home/user/.t3-test" },
      homeDirectory: "/home/user",
      joinPath,
      serverInFlatpakSandbox: false,
      readFileString: (path) => {
        assert.equal(path, "/home/user/.t3-test/userdata/desktop-settings.json");
        return JSON.stringify({ linuxPasswordStore: "kwallet6" });
      },
    });

    assert.equal(preference, "kwallet6");
  });

  it("reads a sandboxed Flatpak's settings from Electron's user data, never ~/.f10", () => {
    const appDir = "/home/user/.var/app/app.f10code.F10Code";
    const flatpak = {
      FLATPAK_ID: "app.f10code.F10Code",
      XDG_DATA_HOME: `${appDir}/data`,
      XDG_CONFIG_HOME: `${appDir}/config`,
    };
    const settingsPathFor = (env: NodeJS.ProcessEnv, serverInFlatpakSandbox: boolean) => {
      const read: Array<string> = [];
      resolveEarlyLinuxPasswordStorePreference({
        env,
        homeDirectory: "/home/user",
        joinPath,
        serverInFlatpakSandbox,
        readFileString: (path) => {
          read.push(path);
          throw new Error("missing");
        },
      });
      return read;
    };

    // The fence can write the server's state dir, so main's settings live in its user data instead.
    assert.deepEqual(settingsPathFor(flatpak, true), [
      `${appDir}/config/f10code/desktop-settings.json`,
    ]);
    assert.deepEqual(settingsPathFor(flatpak, false), [
      "/home/user/.f10/userdata/desktop-settings.json",
    ]);
    // T3CODE_HOME moves the server's base, not main's own settings in its user data.
    assert.deepEqual(settingsPathFor({ ...flatpak, T3CODE_HOME: "/var/data/home" }, true), [
      `${appDir}/config/f10code/desktop-settings.json`,
    ]);
  });

  it("falls back to auto when the early settings document is missing or invalid", () => {
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: {},
      homeDirectory: "/home/user",
      joinPath,
      serverInFlatpakSandbox: false,
      readFileString: () => {
        throw new Error("missing");
      },
    });

    assert.equal(preference, "auto");
  });

  describe("resolveLinuxDisableFeaturesSwitch", () => {
    const hyprland = { XDG_CURRENT_DESKTOP: "Hyprland", XDG_SESSION_TYPE: "wayland" };
    const releaseCommits: Record<string, string> = {
      "0.48.0": "5ee35f914f921e5696030698e74fb5566a804768",
      "0.48.1": "29e2e59fdbab8ed2cc23a20e3c6043d5decb5cdc",
      "0.50.1": "4e242d086e20b32951fdc0ebcbfb4d41b5be8dcc",
    };
    const hyprctlVersion =
      (version: string, overrides: Record<string, unknown> = {}) =>
      () =>
        JSON.stringify({
          commit: releaseCommits[version] ?? "0123456789abcdef0123456789abcdef01234567",
          version,
          dirty: false,
          tag: `v${version}`,
          flags: [],
          ...overrides,
        });
    const brokenHyprland = {
      env: hyprland,
      ozonePlatform: "wayland",
      enableFeatures: null,
      disableFeatures: null,
      readHyprctlVersionJson: hyprctlVersion("0.48.1"),
    };

    it.each(["0.48.0"])("disables the color manager on Hyprland %s", (version) => {
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({
          ...brokenHyprland,
          readHyprctlVersionJson: hyprctlVersion(version),
        }),
        "FontDataServiceLinux,WebAssemblyTrapHandler,WaylandWpColorManagerV1",
      );
    });

    it("disables the font data service and WebAssembly trap handler on every Linux session, keeping the user's list", () => {
      const session = { ...brokenHyprland, env: {}, ozonePlatform: "x11" };
      assert.equal(
        resolveLinuxDisableFeaturesSwitch(session),
        "FontDataServiceLinux,WebAssemblyTrapHandler",
      );
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({ ...session, disableFeatures: "Foo" }),
        "Foo,FontDataServiceLinux,WebAssemblyTrapHandler",
      );
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({
          ...session,
          enableFeatures: "FontDataServiceLinux,WebAssemblyTrapHandler",
        }),
        null,
      );
    });
  });

  it("encrypts through the Secret portal in a Flatpak, keeping the user's list", () => {
    const pages = "IsolateSandboxedIframes:grouping/per-document";
    const feature = "SecretPortalKeyProviderUseForEncryption";
    assert.equal(resolveEnableFeaturesSwitch({ flatpak: false, enableFeatures: null }), pages);
    assert.equal(
      resolveEnableFeaturesSwitch({ flatpak: true, enableFeatures: null }),
      `${pages},${feature}`,
    );
    assert.equal(
      resolveEnableFeaturesSwitch({ flatpak: true, enableFeatures: "Foo" }),
      `Foo,${pages},${feature}`,
    );
    assert.equal(
      resolveEnableFeaturesSwitch({ flatpak: true, enableFeatures: `${pages},${feature}` }),
      null,
    );
  });
});

describe("Linux device scale persistence failures", () => {
  const input = {
    env: { T3CODE_HOME: "/isolated" },
    homeDirectory: "/home/user",
    joinPath: NodePath.posix.join,
    serverInFlatpakSandbox: false,
  };

  it("keeps startup available with default scaling when saved state cannot be read", () => {
    const applied: Array<[string, string]> = [];
    restoreEarlyLinuxDeviceScaleFactor({
      ...input,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => "",
        appendSwitch: (name, value) => applied.push([name, value]),
      },
      readFileString: () => {
        throw new Error("ENOENT");
      },
      writeFileString: () => {},
    });
    assert.deepEqual(applied, []);
  });
});
