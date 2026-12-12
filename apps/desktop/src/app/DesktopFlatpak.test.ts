import { describe, expect, it } from "vite-plus/test";

import {
  activeHostPath,
  hostCommandArgs,
  hostPath,
  parseFlatpakInfo,
  serverRunsInSandbox,
  type FlatpakSandbox,
} from "./DesktopFlatpak.ts";

const appPath = "/home/u/.local/share/flatpak/app/app.f10code.F10Code/x86_64/stable/0123abcd/files";

const info = (policy: string) =>
  [
    "[Application]",
    "name=app.f10code.F10Code",
    "",
    "[Instance]",
    `app-path=${appPath}`,
    "",
    "[Session Bus Policy]",
    "org.freedesktop.Notifications=talk",
    policy,
  ].join("\n");

describe("parseFlatpakInfo", () => {
  it("reads the app path and whether the app may run host commands", () => {
    expect(parseFlatpakInfo(info("org.freedesktop.Flatpak=talk"))).toEqual({
      appPath,
      hostCommands: true,
    });
    expect(parseFlatpakInfo(info(""))).toEqual({ appPath, hostCommands: false });
    // `flatpak override --no-talk-name` leaves the name out or at `none`.
    expect(parseFlatpakInfo(info("org.freedesktop.Flatpak=none"))?.hostCommands).toBe(false);
    expect(parseFlatpakInfo("[Application]\nname=x\n")).toBeUndefined();
  });
});

describe("serverRunsInSandbox", () => {
  it("is true in a Flatpak that may not run host commands", () => {
    const id = "app.f10code.F10Code";
    expect(serverRunsInSandbox(id, info(""))).toBe(true);
    expect(serverRunsInSandbox(id, undefined)).toBe(true);
    expect(serverRunsInSandbox(id, info("org.freedesktop.Flatpak=talk"))).toBe(false);
    expect(serverRunsInSandbox(undefined, info(""))).toBe(false);
  });
});

describe("host paths", () => {
  const sandbox: FlatpakSandbox = { appPath, hostCommands: true };

  it("maps /app to this run's files and leaves host paths alone", () => {
    expect(hostPath(sandbox, "/app/server/t3")).toBe(`${appPath}/server/t3`);
    expect(hostPath(sandbox, "/home/u/project")).toBe("/home/u/project");
    expect(hostPath(sandbox, "/application/x")).toBe("/application/x");
  });

  it("names the files through the active link an update repoints", () => {
    expect(activeHostPath(sandbox, "/app/server/t3")).toBe(
      "/home/u/.local/share/flatpak/app/app.f10code.F10Code/x86_64/stable/active/files/server/t3",
    );
  });

  it("runs the command on the host with only the given environment and descriptors", () => {
    expect(
      hostCommandArgs({
        sandbox,
        command: "/app/server/t3",
        args: ["--bootstrap-fd", "3"],
        cwd: "/home/u",
        env: { T3CODE_CLI_PATH: "/home/u/.f10/bin/f10", T3CODE_PORT: undefined },
        forwardFds: [3, 4],
      }),
    ).toEqual([
      "--host",
      "--watch-bus",
      "--directory=/home/u",
      "--forward-fd=3",
      "--forward-fd=4",
      "--env=T3CODE_CLI_PATH=/home/u/.f10/bin/f10",
      `${appPath}/server/t3`,
      "--bootstrap-fd",
      "3",
    ]);
  });
});
