import { describe, expect, it } from "vite-plus/test";

import { composeHostFolderOverride } from "./flatpakOverride.ts";

const HOME = "/home/ada";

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
  ])("refuses %s, inside a hidden folder of home", (_name, input) => {
    expect(composeHostFolderOverride(input, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("hidden"),
    });
  });

  it("refuses a path with a colon, which --filesystem reads as a mode", () => {
    expect(composeHostFolderOverride(`${HOME}/code/a:ro`, HOME)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(":"),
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
    ["a dot folder that is not at home's top", `${HOME}/code/.hidden`, `${HOME}/code/.hidden`],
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
