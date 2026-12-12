// oxlint-disable-next-line effecttsgo/node-builtin-import -- startup decides before Effect's async FileSystem may yield (Clerk's privileged scheme).
import * as NodeFS from "node:fs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * The Flatpak this desktop app runs in. Its server runs on the host through `flatpak-spawn --host`
 * whenever the app may (`hostCommands`), so git, agents, terminals and VMs see the host as an
 * AppImage's server does. Paths it hands the host must be host paths: `/app` is the sandbox's
 * name for `appPath`. Packaging: packaging/flatpak, docs/operations/06_f10-release.md.
 */
export interface FlatpakSandbox {
  /** The host path of this run's app files, mounted at `/app` in the sandbox. */
  readonly appPath: string;
  /** Whether the sandbox may talk to org.freedesktop.Flatpak, which runs commands on the host. */
  readonly hostCommands: boolean;
}

/** Where the manifest unpacks the server archive, a server that runs without the runtime's libraries. */
export const FLATPAK_SERVER_EXECUTABLE = "/app/server/t3";

const FLATPAK_INFO_PATH = "/.flatpak-info";

/** Reads `/.flatpak-info`, the keyfile Flatpak writes into every sandbox. */
export const parseFlatpakInfo = (text: string): FlatpakSandbox | undefined => {
  let section = "";
  let appPath: string | undefined;
  let hostCommands = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1);
      continue;
    }
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (section === "Instance" && key === "app-path") appPath = value;
    if (
      section === "Session Bus Policy" &&
      key === "org.freedesktop.Flatpak" &&
      (value === "talk" || value === "own")
    ) {
      hostCommands = true;
    }
  }
  return appPath ? { appPath, hostCommands } : undefined;
};

let flatpakInfoRead: { readonly text: string | undefined } | undefined;

/** `/.flatpak-info`, read once per process so every caller decides alike, and synchronously so startup never yields. */
const flatpakInfoOnce = () => {
  if (flatpakInfoRead === undefined) {
    let text: string | undefined;
    try {
      text = NodeFS.readFileSync(FLATPAK_INFO_PATH, "utf8");
    } catch {
      text = undefined;
    }
    flatpakInfoRead = { text };
  }
  return flatpakInfoRead.text;
};

export const read = Effect.gen(function* () {
  if (!(yield* HostProcess.Environment).FLATPAK_ID) return Option.none<FlatpakSandbox>();
  return Option.fromNullishOr(parseFlatpakInfo(flatpakInfoOnce() ?? ""));
});

/** Whether this process runs in a Flatpak. Fails closed: `FLATPAK_ID` alone counts. */
export const isSandboxed = Effect.gen(function* () {
  return Boolean((yield* HostProcess.Environment).FLATPAK_ID);
});

/** Whether the server runs on the host: in a Flatpak that may run host commands. */
export const hostServer = read.pipe(Effect.map(Option.filter((sandbox) => sandbox.hostCommands)));

/**
 * Whether this run's server runs in the sandbox: a Flatpak that may not run host commands, or
 * whose `/.flatpak-info` can't be read. Every Flatpak once its manifest drops org.freedesktop.Flatpak.
 */
export const serverRunsInSandbox = (
  flatpakId: string | undefined,
  flatpakInfo: string | undefined,
): boolean => Boolean(flatpakId) && parseFlatpakInfo(flatpakInfo ?? "")?.hostCommands !== true;

/** `serverRunsInSandbox` for this process. Startup reads it once into `DesktopEnvironment`. */
export const serverInSandbox = Effect.gen(function* () {
  const flatpakId = (yield* HostProcess.Environment).FLATPAK_ID;
  return flatpakId ? serverRunsInSandbox(flatpakId, flatpakInfoOnce()) : false;
});

const underApp = (path: string) => path === "/app" || path.startsWith("/app/");

/** `path` as the host names it, for the files of this run. */
export const hostPath = (sandbox: FlatpakSandbox, path: string) =>
  underApp(path) ? `${sandbox.appPath}${path.slice("/app".length)}` : path;

/**
 * Whether `path` is gone on the host. An update moves the running deploy, and with it `appPath`,
 * into the installation's `.removed` folder, so this run's files have no host path until a
 * restart. False when the host can't be asked: starting the server reports that better.
 */
export const hostFileMissing = Effect.fn("DesktopFlatpak.hostFileMissing")(
  function* (sandbox: FlatpakSandbox, path: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make("flatpak-spawn", [
        "--host",
        "sh",
        "-c",
        '[ -e "$1" ] || exit 3',
        "sh",
        hostPath(sandbox, path),
      ]),
    );
    return exitCode === 3;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

/**
 * `path` through the installation's `active` link, which an update repoints, for files that must
 * outlive this run (the `f10` command). `appPath` is `<branch dir>/<commit>/files`.
 */
export const activeHostPath = (sandbox: FlatpakSandbox, path: string) => {
  if (!underApp(path)) return path;
  const commitDirectory = sandbox.appPath.replace(/\/files\/?$/u, "");
  const branchDirectory = commitDirectory.slice(0, commitDirectory.lastIndexOf("/"));
  return `${branchDirectory}/active/files${path.slice("/app".length)}`;
};

/**
 * `flatpak-spawn` arguments that run `command` on the host. The host process gets the session's
 * environment plus `env`, never the sandbox's, and is killed when this app's bus connection
 * closes, so a crashed app leaves no server behind.
 */
export const hostCommandArgs = (input: {
  readonly sandbox: FlatpakSandbox;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forwardFds: ReadonlyArray<number>;
}): ReadonlyArray<string> => [
  "--host",
  "--watch-bus",
  `--directory=${hostPath(input.sandbox, input.cwd)}`,
  ...input.forwardFds.map((fd) => `--forward-fd=${fd}`),
  ...Object.entries(input.env).flatMap(([name, value]) =>
    value === undefined ? [] : [`--env=${name}=${value}`],
  ),
  hostPath(input.sandbox, input.command),
  ...input.args,
];
