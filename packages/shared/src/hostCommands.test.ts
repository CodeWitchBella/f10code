import { describe, expect, it } from "vite-plus/test";

import { hostFolderCommand, vmBrokerInstallCommand, vmIsolationCommand } from "./hostCommands.ts";

// Every field here is what a server under an agent's control could send.
describe("host commands", () => {
  it("installs the launcher only from a known apt suite", () => {
    expect(vmIsolationCommand({ type: "launcher-package", suite: "nightly" })).toContain(
      '"Suites: nightly"',
    );
    expect(
      vmIsolationCommand({ type: "launcher-package", suite: '"; id; "' as "stable" }),
    ).toBeNull();
  });

  it("gives subordinate ids only past the host's own users", () => {
    expect(vmIsolationCommand({ type: "subids", first: 589_824 })).toBe(
      'sudo usermod --add-subuids 589824-655359 --add-subgids 589824-655359 "$USER"',
    );
    for (const first of [0, 1000, 99_999, 2 ** 32 - 65_536, 100_000.5, Number.NaN]) {
      expect(vmIsolationCommand({ type: "subids", first })).toBeNull();
    }
  });

  it("installs the broker only from the app's own Flatpak", () => {
    expect(vmBrokerInstallCommand("nightly")).toBe(
      '"$(flatpak info --show-location app.f10code.F10Code//nightly)/files/libexec/f10-vm/f10-vm-launch" broker install',
    );
    for (const branch of ["", "x$(id)", "a b", "x)/../y", 'x"', "stable\nid"]) {
      expect(vmBrokerInstallCommand(branch)).toBeNull();
    }
  });

  it("grants a project folder, never a home, a hidden or a system one", () => {
    expect(hostFolderCommand("/home/ada/it's; id", "grant")).toBe(
      "flatpak override --user --filesystem='/home/ada/it'\\''s; id' app.f10code.F10Code",
    );
    expect(hostFolderCommand("/srv/repo", "revoke")).toBe(
      "flatpak override --user --nofilesystem=/srv/repo app.f10code.F10Code",
    );
    for (const path of [
      "/",
      "/home",
      "/var/home",
      "/home/ada",
      "/home/ada/.ssh",
      "/var/home/ada/.config/systemd",
      "/home/ada/code/..",
      "/root/.ssh",
      "/etc",
      "~/code",
      "/srv/a\nid",
    ]) {
      expect(hostFolderCommand(path, "grant")).toBeNull();
    }
  });
});
