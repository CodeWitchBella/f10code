import type {
  DesktopDiscoveredSshHost,
  DesktopSshEnvironmentTarget,
  DesktopSshPairInput,
  DesktopSshPairResult,
} from "@t3tools/contracts";
import { appSshArgs, appSshFiles, prepareAppSsh, SshClientArgs } from "@t3tools/ssh/appIdentity";
import * as SshAuth from "@t3tools/ssh/auth";
import { resolveSshTarget, targetConnectionKey } from "@t3tools/ssh/command";
import { discoverSshHosts } from "@t3tools/ssh/config";
import {
  type SshCommandError,
  type SshHostDiscoveryError,
  type SshInvalidTargetError,
  SshPasswordPromptError,
} from "@t3tools/ssh/errors";
import * as SshPairing from "@t3tools/ssh/pairing";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";

type DesktopSshEnvironmentRuntimeServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path;

export class DesktopSshEnvironment extends Context.Service<
  DesktopSshEnvironment,
  {
    readonly discoverHosts: (input?: {
      readonly homeDir?: string;
    }) => Effect.Effect<readonly DesktopDiscoveredSshHost[], SshHostDiscoveryError>;
    readonly resolveHost: (
      alias: string,
    ) => Effect.Effect<DesktopSshEnvironmentTarget, SshCommandError | SshInvalidTargetError>;
    /** Asks F10 on the host for a pairing link; changes nothing there without a confirmed plan. */
    readonly pairEnvironment: (
      input: DesktopSshPairInput,
    ) => Effect.Effect<
      DesktopSshPairResult,
      SshCommandError | SshInvalidTargetError | SshPasswordPromptError | PlatformError.PlatformError
    >;
  }
>()("@t3tools/desktop/ssh/DesktopSshEnvironment") {}

export interface DesktopSshEnvironmentLayerOptions {
  readonly clientArgs?: ReadonlyArray<string>;
  /** Where host suggestions come from in place of `~/.ssh`. */
  readonly sshDirectory?: string;
  /** This desktop's own remote access settings, which a remote without any can copy. */
  readonly remoteAccessSettings?: Effect.Effect<SshPairing.RemoteAccessSettings | null>;
}

/** A sandboxed Flatpak has no `~/.ssh`: its ssh uses the app's own files, as its server's git does. */
export const resolveAppSsh = Effect.fn("desktop.ssh.resolveAppSsh")(function* (
  baseDir: string,
  serverInFlatpakSandbox: boolean,
) {
  if (!serverInFlatpakSandbox) return {};
  const files = appSshFiles(yield* Path.Path, baseDir);
  yield* prepareAppSsh(files).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not prepare the app's ssh config.", cause)),
  );
  return { clientArgs: appSshArgs(files), sshDirectory: files.directory };
});

const isSshPasswordPromptError = Schema.is(SshPasswordPromptError);

export function isDesktopSshPasswordPromptCancellation(
  error: unknown,
): error is SshPasswordPromptError {
  return (
    isSshPasswordPromptError(error) &&
    DesktopSshPasswordPrompts.isDesktopSshPasswordPromptCancellation(error.cause)
  );
}

function unexpectedPasswordPromptError(error: never): never {
  throw new Error(`Unhandled desktop SSH password prompt error: ${String(error)}`);
}

function toSshPasswordPromptError(
  cause: DesktopSshPasswordPrompts.DesktopSshPasswordPromptRequestError,
): SshPasswordPromptError {
  let message: string;
  switch (cause._tag) {
    case "DesktopSshPromptRequestIdGenerationError":
      message = "Secure randomness is unavailable.";
      break;
    case "DesktopSshPromptWindowUnavailableError":
    case "DesktopSshPromptPresentationError":
      message = "T3 Code window is not available for SSH authentication.";
      break;
    case "DesktopSshPromptTimedOutError":
      message = `SSH authentication timed out for ${cause.destination}.`;
      break;
    case "DesktopSshPromptCancelledError":
      message = `SSH authentication cancelled for ${cause.destination}.`;
      break;
    case "DesktopSshPromptWindowClosedError":
      message = "SSH authentication was cancelled because the app window closed.";
      break;
    case "DesktopSshPromptServiceStoppedError":
      message = "SSH password prompt service stopped.";
      break;
    default:
      return unexpectedPasswordPromptError(cause);
  }
  return new SshPasswordPromptError({ message, cause });
}

const makePasswordPrompt = (
  prompts: DesktopSshPasswordPrompts.DesktopSshPasswordPrompts["Service"],
): SshAuth.SshPasswordPrompt["Service"] => ({
  isAvailable: true,
  request: (request: SshAuth.SshPasswordRequest) =>
    prompts.request(request).pipe(Effect.mapError(toSshPasswordPromptError)),
});

/** @public */
export const make = Effect.fn("desktop.ssh.make")(function* (
  options: DesktopSshEnvironmentLayerOptions,
) {
  const { sshDirectory } = options;
  const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
  const random = yield* SecureRandom.SecureRandom;
  const runtimeContext = yield* Effect.context<DesktopSshEnvironmentRuntimeServices>();
  const passwordPrompt = SshAuth.SshPasswordPrompt.of(makePasswordPrompt(prompts));
  const secrets = new Map<string, string>();
  // Kept here rather than in the window, so what the user confirmed is what the host gets.
  let proposed:
    | { readonly id: string; readonly target: string; readonly plan: SshPairing.RemoteSetupPlan }
    | undefined;

  return DesktopSshEnvironment.of({
    discoverHosts: Effect.fn("desktop.ssh.discoverHosts")(function* (input) {
      return yield* discoverSshHosts({
        ...input,
        ...(sshDirectory === undefined ? {} : { sshDirectory }),
      });
    }, Effect.provide(runtimeContext)),
    resolveHost: Effect.fn("desktop.ssh.resolveHost")(function* (alias) {
      return yield* resolveSshTarget(alias.trim());
    }, Effect.provide(runtimeContext)),
    pairEnvironment: Effect.fn("desktop.ssh.pairEnvironment")(
      function* ({ target, label, confirmedPlanId }) {
        const targetKey = targetConnectionKey(target);
        // An unknown plan sets nothing up: the host is asked again and the user confirms again.
        const confirmed =
          confirmedPlanId !== undefined &&
          proposed?.id === confirmedPlanId &&
          proposed.target === targetKey
            ? proposed.plan
            : undefined;
        proposed = undefined;
        const outcome = yield* SshPairing.pairOverSsh(target, {
          secrets,
          local: yield* options.remoteAccessSettings ?? Effect.succeed(null),
          label,
          setup: confirmed,
        });
        if (outcome.type === "paired") secrets.delete(targetKey);
        if (outcome.type !== "needs-setup") return outcome;
        const id = yield* random.uuidV4();
        proposed = { id, target: targetKey, plan: outcome.plan };
        return { type: "needs-setup" as const, planId: id, changes: outcome.plan.changes };
      },
      Effect.provideService(SshAuth.SshPasswordPrompt, passwordPrompt),
      Effect.provide(runtimeContext),
    ),
  });
});

export const layer = (options: DesktopSshEnvironmentLayerOptions = {}) =>
  Layer.effect(DesktopSshEnvironment, make(options)).pipe(
    Layer.provide(Layer.succeed(SshClientArgs, options.clientArgs ?? [])),
  );
