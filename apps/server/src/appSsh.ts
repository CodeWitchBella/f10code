import { ServerSshKeyError, type ServerSshKey } from "@t3tools/contracts";
import { flatpakOverrideAppId } from "@t3tools/shared/flatpakOverride";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  appGitSshCommand,
  appSshArgs,
  appSshFiles,
  ensureAppSshKey,
  FLATPAK_SSH_AUTH_SOCKET,
  prepareAppSsh,
} from "@t3tools/ssh/appIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "./config.ts";
import { SandboxMode } from "./sandboxMode.ts";

/**
 * In sandbox mode every git this server starts, the VM git route's upstream push included, goes
 * over ssh with the app's own files: the sandbox has no `~/.ssh`. Before anything reads the
 * environment. Returns the args for the server's own ssh runs (`SshClientArgs`).
 */
export const useAppSshForGit = Effect.fn("AppSsh.useForGit")(function* (options: {
  readonly sandboxMode: boolean;
  readonly baseDir: string;
}) {
  if (!options.sandboxMode) return [];
  const files = appSshFiles(yield* Path.Path, options.baseDir);
  yield* prepareAppSsh(files).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not prepare the app's ssh config.", cause)),
  );
  (yield* HostProcess.Environment).GIT_SSH_COMMAND = appGitSshCommand(files);
  return appSshArgs(files);
});

export class AppSsh extends Context.Service<
  AppSsh,
  {
    /** The app's public key, made on first call; `null` outside sandbox mode. */
    readonly key: Effect.Effect<ServerSshKey | null, ServerSshKeyError>;
  }
>()("t3/appSsh") {}

const make = Effect.gen(function* () {
  const sandboxMode = yield* SandboxMode;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const files = appSshFiles(yield* Path.Path, baseDir);
  const keygen = yield* Semaphore.make(1);
  const appId = flatpakOverrideAppId(yield* HostProcess.FlatpakInfo);
  const flatpakOverride = (flag: string) => `flatpak override --user ${flag} ${appId}`;

  const key = Effect.fn("AppSsh.key")(function* () {
    if (!sandboxMode) return null;
    const publicKey = yield* keygen
      .withPermits(1)(ensureAppSshKey(files))
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((error) => new ServerSshKeyError({ reason: error.message })),
      );
    return {
      publicKey,
      hostAgentConnected: yield* fs
        .exists(FLATPAK_SSH_AUTH_SOCKET)
        .pipe(Effect.orElseSucceed(() => false)),
      hostAgentGrantCommand: flatpakOverride("--socket=ssh-auth"),
      hostAgentRevokeCommand: flatpakOverride("--nosocket=ssh-auth"),
    };
  });

  return AppSsh.of({ key: key() });
});

export const layer = Layer.effect(AppSsh, make);
