import { gitConfigEntriesEnv, inspectHostGit, noHooksGitConfig } from "@t3tools/shared/hostGit";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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
  refusal: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.refusal;
  }
}

const isRefused = Schema.is(HostGitRefusedError);

/** The text for the user when Git was not started because of its config, from any wrapping error. */
export const hostGitRefusal = (error: unknown): string | undefined => {
  for (let cause = error; typeof cause === "object" && cause !== null;) {
    if (isRefused(cause)) return cause.message;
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

/** Where Git looks for the repository: `-C` moves on from the cwd, `--git-dir` names it. */
const gitLocation = (path: Path.Path, command: ChildProcess.StandardCommand, cwd: string) => {
  const args = command.args.map(text);
  let folder = cwd;
  let gitDir: string | undefined;
  for (let index = 0; args[index]?.startsWith("-"); index++) {
    const arg = args[index]!;
    if (arg === "-C") folder = path.resolve(folder, args[++index] ?? "");
    else if (arg === "--git-dir") gitDir = args[++index];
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

  const prepareStandard = Effect.fnUntraced(function* (command: ChildProcess.StandardCommand) {
    const { options } = command;
    const given = options.env;
    const env: Record<string, string | undefined> =
      given === undefined || options.extendEnv === true ? { ...hostEnvironment } : {};
    for (const [name, value] of Object.entries(given ?? {})) {
      env[name] = value === undefined ? undefined : text(value);
    }
    let configuredHooks: ReadonlyArray<string> = [];
    if (USES_REPOSITORY.test(programName(command))) {
      const cwd = path.resolve(options.cwd ?? ".");
      const inspected = yield* Effect.tryPromise({
        try: () => inspectHostGit({ ...gitLocation(path, command, cwd), env, platform }),
        catch: (cause) =>
          new HostGitRefusedError({
            refusal: "Could not read this project's Git config, so Git was not started.",
            cause,
          }),
      }).pipe(
        Effect.filterOrFail(
          ({ refusal }) => refusal === undefined,
          ({ refusal }) => new HostGitRefusedError({ refusal: refusal ?? "" }),
        ),
        Effect.mapError((cause) =>
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "ChildProcess",
            method: "spawn",
            pathOrDescriptor: cwd,
            description: cause.message,
            cause,
          }),
        ),
      );
      configuredHooks = inspected.configuredHooks;
    }
    return ChildProcess.make(command.command, command.args, {
      ...options,
      env: { ...given, ...gitConfigEntriesEnv(env, noHooksGitConfig(configuredHooks), platform) },
      extendEnv: given === undefined || options.extendEnv === true,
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
