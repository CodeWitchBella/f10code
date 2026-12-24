import { describe, expect, it } from "vite-plus/test";

import {
  composeHostFolderOverride as composeFor,
  flatpakFolderGrants,
  flatpakOverrideAppId,
} from "./flatpakOverride.ts";

const HOME = "/home/ada";
const composeHostFolderOverride = (path: string, home: string) =>
  composeFor(path, home, "app.f10code.F10Code");

describe("composeHostFolderOverride", () => {
  it.each([
    ["home itself", HOME],
    ["home with a trailing slash", `${HOME}/`],
    ["home as ~", "~"],
    ["the root", "/"],
    ["the folder holding home", "/home"],
    ["home reached through ..", `${HOME}/code/..`],
    ["root reached through ..", "/home/../.."],
  ])("refuses %s, which is or contains home", (_name, input) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("home folder"),
    });
  });

  it.each([
    ["~/.config", "~/.config"],
    ["a folder deep in ~/.local/share", `${HOME}/.local/share/f10code-vm`],
    ["the app's own data folder", `${HOME}/.var/app/app.f10code.F10Code/data`],
    ["a hidden folder reached through ..", `${HOME}/code/../.ssh`],
    ["a hidden folder further down", `${HOME}/code/.hidden/project`],
  ])("refuses %s, a hidden folder or one inside", (_name, input) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringMatching(/hidden folders/i),
    });
  });

  it("refuses a path with a colon, which --filesystem reads as a mode", () => {
    expect(composeHostFolderOverride(`${HOME}/code/a:ro`, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(":"),
    });
  });

  it.each([
    ["an escaped dot folder", `${HOME}/\\.ssh`, "\\"],
    ["an escaped home", "/home/ad\\a", "\\"],
    ["a newline", `${HOME}/code/a\nb`, "line break"],
    ["a tab", `${HOME}/code/a\tb`, "control character"],
    ["a delete character", `${HOME}/code/a\u007fb`, "control character"],
    ["a text direction mark", `${HOME}/code/\u202Eexe.a`, "invisible character"],
    ["an invisible filler", `${HOME}/code/a\u3164`, "invisible character"],
  ])("refuses %s, which Flatpak would read differently", (_name, input, reason) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(reason),
    });
  });

  it.each([
    ["/run/user/1000", "/run holds"],
    ["/var/run/docker.sock", "/var/run holds"],
    ["/etc", "/etc holds"],
    ["/usr/local/src", "/usr holds"],
    ["/proc/1", "/proc holds"],
    ["/sys", "/sys holds"],
    ["/dev/shm", "/dev holds"],
    ["/boot", "/boot holds"],
    ["/var/lib/docker", "/var/lib holds"],
    ["/var", "contains /var/run"],
    ["/sysroot/ostree/deploy/fedora/var/home/ada", "/sysroot holds"],
  ])("refuses the system path %s", (input, reason) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(reason),
    });
  });

  it.each([
    ["/home with home in /var/home", "/home", "home folder"],
    ["/var/home with home in /var/home", "/var/home", "home folder"],
    ["home through /home", "/home/ada", "home folder"],
    ["a dot folder through /home", "/home/ada/.ssh", "Hidden folders"],
    ["a dot folder through /var/home", "/var/home/ada/.config", "Hidden folders"],
  ])("treats /home and /var/home alike: refuses %s", (_name, input, reason) => {
    expect(composeHostFolderOverride(input, "/var/home/ada")).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(reason),
    });
  });

  it("refuses a dot folder through /var/home when home is in /home", () => {
    expect(composeHostFolderOverride("/var/home/ada/.ssh", HOME)).toMatchObject({
      kind: "refused",
    });
  });

  it.each([["code/project"], ["./project"], [""]])("refuses the relative path %j", (input) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({ kind: "refused" });
  });

  it("composes both commands for a normal project folder", () => {
    expect(composeHostFolderOverride(`${HOME}/code/project`, HOME)).toEqual({
      kind: "command",
      path: `${HOME}/code/project`,
      grantCommand: `flatpak override --user --filesystem=${HOME}/code/project app.f10code.F10Code`,
      revokeCommand: `flatpak override --user --nofilesystem=${HOME}/code/project app.f10code.F10Code`,
    });
  });

  it.each([
    ["trailing slashes", `${HOME}/code/project//`, `${HOME}/code/project`],
    [".. and . segments", `${HOME}/code/./other/../project`, `${HOME}/code/project`],
    ["~ for home", "~/code/project", `${HOME}/code/project`],
    ["a folder outside home", "/srv/repos/project", "/srv/repos/project"],
  ])("normalises %s before checking", (_name, input, path) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({ kind: "command", path });
  });

  it("does not treat a sibling sharing home's prefix as home", () => {
    expect(composeHostFolderOverride("/home/adam/code", HOME)).toMatchObject({
      kind: "command",
      path: "/home/adam/code",
    });
  });

  it("shell-quotes spaces, quotes and $", () => {
    const result = composeHostFolderOverride(`${HOME}/my code/it's $HOME "x"`, HOME);
    expect(result).toMatchObject({
      kind: "command",
      grantCommand: `flatpak override --user --filesystem='${HOME}/my code/it'\\''s $HOME "x"' app.f10code.F10Code`,
      revokeCommand: `flatpak override --user --nofilesystem='${HOME}/my code/it'\\''s $HOME "x"' app.f10code.F10Code`,
    });
  });

  it("normalises a home given with a trailing slash", () => {
    expect(composeHostFolderOverride("/home/ada", "/home/ada/")).toMatchObject({
      kind: "refused",
    });
  });
});

describe("flatpakOverrideAppId", () => {
  it("is the Flatpak's own app id, else F10 Code's", () => {
    expect(
      flatpakOverrideAppId("[Application]\nname=org.example.Fork\n[Instance]\nbranch=stable\n"),
    ).toBe("org.example.Fork");
    expect(flatpakOverrideAppId(null)).toBe("app.f10code.F10Code");
    expect(flatpakOverrideAppId("[Context]\nname=org.example.Fork\n")).toBe("app.f10code.F10Code");
    expect(flatpakOverrideAppId("[Application]\nname=x; rm -rf ~\n")).toBe("app.f10code.F10Code");
  });

  it("goes into both folder commands", () => {
    expect(composeFor(`${HOME}/code/project`, HOME, "org.example.Fork")).toMatchObject({
      grantCommand: `flatpak override --user --filesystem=${HOME}/code/project org.example.Fork`,
      revokeCommand: `flatpak override --user --nofilesystem=${HOME}/code/project org.example.Fork`,
    });
  });
});

describe("flatpakFolderGrants", () => {
  it("reads the folder grants of the keyfile's Context, overrides included", () => {
    const info = [
      "[Application]",
      "name=app.f10code.F10Code",
      "filesystems=/not/context;",
      "",
      "[Context]",
      "shared=ipc;",
      "filesystems=xdg-download;~/code:ro;/srv/projects;!/srv/projects/private;home;/data:create;",
      "",
    ].join("\n");
    expect(flatpakFolderGrants(info, HOME)).toEqual([
      `${HOME}/code`,
      "/srv/projects",
      HOME,
      "/data",
    ]);
    expect(flatpakFolderGrants("[Context]\nfilesystems=host;\n", HOME)).toBe("all");
    expect(flatpakFolderGrants("[Context]\nshared=ipc;\n", HOME)).toEqual([]);
  });
});
