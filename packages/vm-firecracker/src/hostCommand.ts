/**
 * Runs one of the host's programs in a transient user unit, where VMs start: the gateway's fence
 * maps only the user's uid (`fence/namespaces.rs`), so in it root's files and a VM's both read as
 * uid 65534, setuid newuidmap can't work, and no ACL can name a VM's uid.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as SystemdUnits from "./systemdUnits.ts";
import type { LauncherRun } from "./vmBroker.ts";

const COMMAND_TIMEOUT = Duration.seconds(5);
// Past the command's own: for a user manager that answers nothing.
const UNIT_TIMEOUT = Duration.seconds(8);

const runInUnit = Effect.fn("HostCommand.run")(
  function* (commands: ReadonlyArray<ReadonlyArray<string>>, input?: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { XDG_RUNTIME_DIR: runtimeDirectory } = yield* HostProcess.Environment;
    if (runtimeDirectory === undefined) {
      return { type: "failed", message: "XDG_RUNTIME_DIR is not set." } satisfies LauncherRun;
    }
    // The user's own runtime folder has the same path in the server's namespace and the host's.
    const folder = yield* fs.makeTempDirectoryScoped({
      directory: runtimeDirectory,
      prefix: "f10-check-",
    });
    const stdout = path.join(folder, "stdout");
    const stdin = path.join(folder, "input");
    if (input !== undefined) yield* fs.writeFileString(stdin, input, { mode: 0o600 });
    const manager = yield* SystemdUnits.makeUserManager();
    const name = `${path.basename(folder)}.service`;
    const ended = yield* manager
      .runOneshot(name, {
        commands: commands.map((argv) =>
          argv.map((value) => value.replace(INPUT_FILE, () => stdin)),
        ),
        stdout,
        timeout: COMMAND_TIMEOUT,
      })
      .pipe(
        // Else a grant given up on could still land, after the revoke.
        Effect.onInterrupt(() =>
          manager
            .stop(name, { wait: false })
            .pipe(Effect.interruptible, Effect.timeoutOption("1 second"), Effect.ignore),
        ),
      );
    if (ended?.result === "timeout") return { type: "timedOut" } satisfies LauncherRun;
    return {
      type: "exited",
      code: ended === undefined ? 0 : ended.result === "exit-code" ? ended.execMainStatus : null,
      stdout: yield* fs.readFileString(stdout),
    } satisfies LauncherRun;
  },
  Effect.scoped,
  Effect.timeoutOption(UNIT_TIMEOUT),
  Effect.map(Option.getOrElse((): LauncherRun => ({ type: "timedOut" }))),
  Effect.catch((cause) => Effect.succeed<LauncherRun>({ type: "failed", message: cause.message })),
);

/** How a run ended, in the shape the host VM broker reports a launcher's. */
export type HostRun = LauncherRun;

/** In an argument, stands for the file holding the run's input, whose path only the run knows. */
export const INPUT_FILE = "\0input";

/** One entry per command, run in order until one fails; `exited` is the last one that ran. */
export const HostCommand = Context.Reference<{
  readonly run: (
    commands: ReadonlyArray<ReadonlyArray<string>>,
    input?: string,
  ) => Effect.Effect<LauncherRun, never, FileSystem.FileSystem | Path.Path>;
}>("@t3tools/vm-firecracker/hostCommand/HostCommand", {
  defaultValue: () => ({ run: runInUnit }),
});

/** Why a run gave no answer, whatever the command would have said; undefined when it ran. */
export const unanswered = (run: LauncherRun): string | undefined =>
  run.type === "timedOut"
    ? "systemd's user manager did not answer in time"
    : run.type === "failed"
      ? run.message.replace(/\.$/u, "")
      : undefined;

/** `stat`'s type and permission bits, and the owner, as the host sees them. */
export interface HostStat {
  readonly mode: number;
  readonly uid: number;
}

/** The command that stats `files` without following a link in the last component. */
export const statCommand = (files: ReadonlyArray<string>): ReadonlyArray<string> => [
  "/usr/bin/stat",
  "--format=%f %u",
  "--",
  ...files,
];

/** `statCommand`'s answer, one entry per file in order; undefined unless it is exactly that. */
export const parseStats = (stdout: string, count: number): ReadonlyArray<HostStat> | undefined => {
  const stats = stdout
    .trimEnd()
    .split("\n")
    .flatMap((line) => {
      const match = /^([0-9a-f]+) ([0-9]+)$/u.exec(line);
      return match === null
        ? []
        : [{ mode: Number.parseInt(match[1]!, 16), uid: Number(match[2]) }];
    });
  return stats.length === count ? stats : undefined;
};

/**
 * The executables of every process of the user's, one per line. Behind a fence `/proc` hides those
 * outside it, so a unit looks. Undefined unless the answer names this process too: a list that
 * misses it misses others.
 */
export const hostExecutables = Effect.fn("HostCommand.hostExecutables")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const own = yield* fs.readLink("/proc/self/exe").pipe(Effect.orElseSucceed(() => undefined));
  const run = yield* (yield* HostCommand).run([
    [
      "/usr/bin/find",
      "/proc",
      "-mindepth",
      "2",
      "-maxdepth",
      "2",
      "-name",
      "exe",
      "-printf",
      "%l\\n",
    ],
  ]);
  // find exits with 1 for other users' processes, which it can't read.
  if (run.type !== "exited" || (run.code !== 0 && run.code !== 1)) return undefined;
  return own !== undefined && run.stdout.split("\n").includes(own) ? run.stdout : undefined;
});
