// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs what a user would paste in their own shell.
import * as NodeChildProcess from "node:child_process";

import { describe, expect, it } from "vite-plus/test";

import { shownPath } from "./hostPath.ts";
import {
  browserSetupCommand,
  databaseRepairCommand,
  hostFolderCommand,
  vmBrokerInstallCommand,
  vmIsolationCommand,
} from "./hostCommands.ts";

/** The words a shell makes of `command`, or null where it isn't installed. */
const wordsIn = (shell: "bash" | "zsh" | "fish", command: string): string | null => {
  const noConfig = { bash: "--norc", zsh: "-f", fish: "--no-config" }[shell];
  const run = NodeChildProcess.spawnSync(shell, [noConfig, "-c", `printf '%s\\n' ${command}`], {
    encoding: "utf8",
  });
  return run.error === undefined ? run.stdout : null;
};

// Every field here is what a server under an agent's control could send.
describe("host commands", () => {
  it("installs the launcher only from a known apt suite", () => {
    expect(vmIsolationCommand({ type: "launcher-package", suite: "nightly" })).toContain(
      "https://dl.f10code.app/apt/nightly.sources",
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
      "/data/ada/.ssh",
      "/sysroot/ostree/deploy/fedora/var/home/ada",
      "~/code",
      "/srv/a\nid",
      "/srv/\u202Edaolnwod",
    ]) {
      expect(hostFolderCommand(path, "grant")).toBeNull();
    }
  });

  it.each(["bash", "zsh", "fish"] as const)("%s reads a path as the one it is", (shell) => {
    for (const home of ["/home/ada/.f10", "/data/it's $HOME; `id` (x) \"y\" ''z'"]) {
      const read = wordsIn(shell, databaseRepairCommand(home)!);
      if (read === null) return;
      expect(read).toBe(`f10\ndoctor\n--base-dir\n${home}\n`);
    }
  });

  it("repairs only a database at a path that every shell reads alike", () => {
    // Fish takes `\\'` inside single quotes for a quote, so there this home would end the word.
    for (const home of [undefined, "", "x", "C:\\Users", "/x\\'; id; #", "/x\u200B"]) {
      expect(databaseRepairCommand(home)).toBeNull();
    }
  });

  it("installs the browser's libraries only with a package manager it knows", () => {
    expect(browserSetupCommand({ need: "libraries", packages: "dnf" })).toMatch(/^sudo dnf /);
    expect(browserSetupCommand({ need: "libraries" })).toBeNull();
  });

  it("shows a file's name without letting it change or flood the text around it", () => {
    expect(shownPath("dir/ünt racked.ts")).toBe("dir/ünt racked.ts");
    expect(shownPath("a\n\u202Egnp.exe")).toBe("a\uFFFD\uFFFDgnp.exe");
    const long = shownPath(`packages/${"nested/".repeat(40)}😀.env`);
    expect(Array.from(long)).toHaveLength(60);
    expect(long).toMatch(/^packages\/nested.*….*\/😀\.env$/u);
  });
});
