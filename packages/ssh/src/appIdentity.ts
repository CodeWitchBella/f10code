import { PRODUCT_NAME } from "@t3tools/shared/distribution";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Where Flatpak puts the host's ssh agent once the user grants `--socket=ssh-auth`. */
export const FLATPAK_SSH_AUTH_SOCKET = "/run/flatpak/ssh-auth";

/** The app's own ssh files, in its home: a sandboxed app has no `~/.ssh`. */
export interface AppSshFiles {
  readonly directory: string;
  readonly config: string;
  readonly identity: string;
  readonly publicKey: string;
  readonly knownHosts: string;
}

export const appSshFiles = (path: Path.Path, baseDir: string): AppSshFiles => {
  const directory = path.join(baseDir, "ssh");
  const identity = path.join(directory, "id_ed25519");
  return {
    directory,
    config: path.join(directory, "config"),
    identity,
    publicKey: `${identity}.pub`,
    knownHosts: path.join(directory, "known_hosts"),
  };
};

/** Every ssh the app runs reads only the app's files. `UserKnownHostsFile` splits on spaces unquoted. */
export const appSshArgs = (files: AppSshFiles): ReadonlyArray<string> => [
  "-F",
  files.config,
  "-i",
  files.identity,
  "-o",
  `UserKnownHostsFile="${files.knownHosts}"`,
];

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** `GIT_SSH_COMMAND` for the same ssh: Git runs it through a shell. */
export const appGitSshCommand = (files: AppSshFiles): string =>
  ["ssh", ...appSshArgs(files)].map(shellQuote).join(" ");

// Nothing can answer ssh's host key question, so a new host is trusted on first use, as typing
// "yes" would; a changed key still fails.
const DEFAULT_CONFIG = `# ${PRODUCT_NAME}'s own ssh config: every ssh the app runs reads this file, never ~/.ssh/config.
Host *
    StrictHostKeyChecking accept-new
`;

/** Creates the app's ssh folder and config; keeps a config that exists. The key waits for `ensureAppSshKey`. */
export const prepareAppSsh = Effect.fn("ssh/appIdentity.prepareAppSsh")(function* (
  files: AppSshFiles,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(files.directory, { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(files.config, DEFAULT_CONFIG, { flag: "wx", mode: 0o600 }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  );
});

class AppSshKeyError extends Schema.TaggedError<AppSshKeyError>()("AppSshKeyError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const isAppSshKeyError = Schema.is(AppSshKeyError);

/** The app's public key, made with ssh-keygen the first time. Callers serialize: two runs race on the files. */
export const ensureAppSshKey = Effect.fn("ssh/appIdentity.ensureAppSshKey")(
  function* (files: AppSshFiles) {
    const fs = yield* FileSystem.FileSystem;
    yield* prepareAppSsh(files);
    if (!(yield* fs.exists(files.identity))) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          "ssh-keygen",
          ["-q", "-t", "ed25519", "-N", "", "-C", PRODUCT_NAME, "-f", files.identity],
          { stdin: "ignore" },
        ),
      );
      const [stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 2 },
      );
      if (exitCode !== 0) {
        return yield* new AppSshKeyError({
          message: `ssh-keygen exited with ${exitCode}: ${stderr.trim()}`,
        });
      }
    }
    return (yield* fs.readFileString(files.publicKey)).trim();
  },
  Effect.scoped,
  Effect.mapError((cause) =>
    isAppSshKeyError(cause)
      ? cause
      : new AppSshKeyError({ message: "Could not create the app's SSH key.", cause }),
  ),
);

/**
 * Arguments every ssh in `command.ts` and `tunnel.ts` starts with: the app's own files where it
 * has no `~/.ssh` (`appSshArgs`), nothing otherwise.
 */
export class SshClientArgs extends Context.Reference<ReadonlyArray<string>>(
  "@t3tools/ssh/appIdentity/SshClientArgs",
  { defaultValue: () => [] },
) {}
