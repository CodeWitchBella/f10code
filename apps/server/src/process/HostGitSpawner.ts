import { HostGitRefusal } from "@t3tools/contracts/vcs";
import { hooksOffEnv, hostGitEnv, inspectHostGit } from "@t3tools/shared/hostGit";
import { hostGitRefusalEnglish } from "@t3tools/shared/hostGitRefusal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Set to start a program that is the user's from then on, such as their editor: its Git is theirs. */
export const UserProgram = Context.Reference<boolean>("t3/process/HostGitSpawner/UserProgram", {
  defaultValue: () => false,
});

class HostGitRefusedError extends Schema.TaggedError<HostGitRefusedError>()("HostGitRefusedError", {
  refusal: HostGitRefusal,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return hostGitRefusalEnglish(this.refusal);
  }
}

const isRefused = Schema.is(HostGitRefusedError);

/** For an error that says why Git was not started: the text, and its parts for clients to translate. */
export const refusalFields = (refusal: HostGitRefusal) => ({
  detail: hostGitRefusalEnglish(refusal),
  refusal,
});

/** The same from an error that has the refusal somewhere in its causes. */
export const hostGitRefusal = (error: unknown) => {
  for (let cause = error; typeof cause === "object" && cause !== null;) {
    if (isRefused(cause)) return refusalFields(cause.refusal);
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return undefined;
};

// Git itself, and the tools that start it in the folder they run in.
const USES_REPOSITORY = /^(?:git|git-lfs|gh|glab|jj|az)(?:\.(?:exe|cmd|bat))?$/iu;

const text = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const programName = ({ command, options }: ChildProcess.StandardCommand) =>
  (options.shell ? (/^\s*"?([^"\s]+)/u.exec(command)?.[1] ?? "") : command).replace(
    /^.*[\\/]/u,
    "",
  );

// Older ones ignore config from the environment, and with it the switch that keeps hooks off.
const MINIMUM_GIT = [2, 31] as const;

/** Where Git looks for the repository: `-C` moves on from the cwd, `--git-dir` names it. */
const gitLocation = (path: Path.Path, command: ChildProcess.StandardCommand, cwd: string) => {
  const args = command.args.map(text);
  let folder = cwd;
  let gitDir: string | undefined;
  for (let index = 0; args[index]?.startsWith("-"); index++) {
    const arg = args[index]!;
    if (arg === "-C") {
      const next = args[++index] ?? "";
      // Not `path.resolve`: after a link, `..` is the parent of where it leads.
      folder = path.isAbsolute(next) ? next : `${folder}/${next}`;
    } else if (arg === "--git-dir") gitDir = args[++index];
    else if (arg.startsWith("--git-dir=")) gitDir = arg.slice("--git-dir=".length);
    else if (arg === "-c" || arg === "--work-tree") index++;
  }
  return { cwd: folder, gitDir };
};

/**
 * The one place that keeps a project's code out of the Git F10 Code runs on this computer. Every
 * child gets config that turns hooks off, so Git obeys it below any tool that starts it, and a
 * new caller can't forget it. Git and the tools that read a repository don't start at all where
 * its config takes a file or a command from the work tree: that can't be switched off.
 */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const path = yield* Path.Path;

  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const foldersOf = (env: Readonly<Record<string, string | undefined>>) =>
    new Set(
      (env.PATH ?? env.Path ?? "")
        .split(platform === "win32" ? ";" : ":")
        .map((entry) => path.normalize(`${entry}/x`).slice(0, -2)),
    );

  const warned = new Set<string>();
  const goodGit = new Set<string>();
  /** The version of a Git too old for this computer's rules. Asks each Git once while it is good. */
  const outdatedGit = Effect.fnUntraced(function* (
    command: string,
    env: Record<string, string | undefined>,
  ) {
    const key = `${command}\0${env.PATH ?? env.Path ?? ""}`;
    if (goodGit.has(key)) return undefined;
    const output = yield* spawner
      .string(ChildProcess.make(command, ["--version"], { env, extendEnv: false }))
      .pipe(Effect.orElseSucceed(() => ""));
    const [, major, minor] = /^git version (\d+)\.(\d+)/u.exec(output) ?? [];
    // No answer: starting the command itself will say why.
    if (major === undefined) return undefined;
    if (
      Number(major) < MINIMUM_GIT[0] ||
      (Number(major) === MINIMUM_GIT[0] && Number(minor) < MINIMUM_GIT[1])
    ) {
      return output.trim();
    }
    goodGit.add(key);
    return undefined;
  });

  const prepareStandard = Effect.fnUntraced(function* (command: ChildProcess.StandardCommand) {
    const { options } = command;
    const given = options.env;
    const env: Record<string, string | undefined> =
      given === undefined || options.extendEnv === true ? { ...hostEnvironment } : {};
    for (const [name, value] of Object.entries(given ?? {})) {
      env[name] = value === undefined ? undefined : text(value);
    }
    const extendEnv = given === undefined || options.extendEnv === true;
    if (!USES_REPOSITORY.test(programName(command))) {
      return ChildProcess.make(command.command, command.args, {
        ...options,
        env: { ...given, ...hooksOffEnv(env, platform) },
        extendEnv,
      });
    }
    const cwd = path.resolve(options.cwd ?? ".");
    const refused = (refusal: HostGitRefusal, cause?: unknown) => {
      const error = new HostGitRefusedError({ refusal, cause });
      return PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "ChildProcess",
        method: "spawn",
        pathOrDescriptor: cwd,
        description: error.message,
        cause: error,
      });
    };
    const inspected = yield* Effect.tryPromise({
      try: () => inspectHostGit({ ...gitLocation(path, command, cwd), env, platform }),
      catch: (cause) => refused({ reason: "config-check-failed" }, cause),
    });
    for (const warning of inspected.warnings) {
      if (warned.has(warning)) continue;
      warned.add(warning);
      yield* Effect.logWarning("Git config that wasn't checked", { warning });
    }
    if (inspected.refusal !== undefined) return yield* refused(inspected.refusal);
    const added = hostGitEnv(env, inspected, platform);
    const cleanEnv = { ...env, ...added };
    // Windows and macOS look a program up before it comes here, with the `PATH` as it was.
    const folder = path.dirname(command.command);
    const isLeftOut =
      folder !== "." &&
      !options.shell &&
      foldersOf(env).has(folder) &&
      !foldersOf(cleanEnv).has(folder);
    const program = isLeftOut
      ? ((yield* resolveCommandPath(path.basename(command.command), { env: cleanEnv }).pipe(
          Effect.provide(services),
        )) ?? path.basename(command.command))
      : command.command;
    const version = yield* outdatedGit(
      /^git(?:\.exe)?$/iu.test(programName(command)) && !options.shell ? program : "git",
      cleanEnv,
    );
    if (version !== undefined) return yield* refused({ reason: "git-too-old", version });
    return ChildProcess.make(program, command.args, {
      ...options,
      env: { ...given, ...added },
      extendEnv,
    });
  });

  const prepare = (
    command: ChildProcess.Command,
  ): Effect.Effect<ChildProcess.Command, PlatformError.PlatformError> =>
    command._tag === "StandardCommand"
      ? prepareStandard(command)
      : Effect.map(Effect.all([prepare(command.left), prepare(command.right)]), ([left, right]) =>
          ChildProcess.pipeTo(left, right, command.options),
        );

  return ChildProcessSpawner.make(
    Effect.fn("HostGitSpawner.spawn")(function* (command) {
      return yield* spawner.spawn((yield* UserProgram) ? command : yield* prepare(command));
    }),
  );
});
