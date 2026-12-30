import type {
  DesktopDiscoveredSshHost,
  DesktopSshEnvironmentTarget,
  DesktopSshPairInput,
  DesktopSshPairResult,
} from "@t3tools/contracts/ipc";
import { SshClientArgs } from "@t3tools/ssh/appIdentity";
import * as SshAuth from "@t3tools/ssh/auth";
import { resolveSshTarget } from "@t3tools/ssh/command";
import { discoverSshHosts } from "@t3tools/ssh/config";
import {
  type SshCommandError,
  type SshHostDiscoveryError,
  type SshInvalidTargetError,
  SshPasswordPromptError,
} from "@t3tools/ssh/errors";
import * as SshPairing from "@t3tools/ssh/pairing";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";
import { makeConfirmSetup } from "./remoteSetupDialog.ts";

type DesktopSshEnvironmentRuntimeServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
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
    /** Asks F10 on the host for a pairing link; changes nothing there unless the user agrees in a native dialog. */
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
  /** Where host suggestions and the password helper are, in place of `~/.ssh` and a temp folder. */
  readonly sshDirectory?: string;
  /** The user's own `known_hosts`, where ssh itself doesn't read it. */
  readonly knownHosts?: string;
  /** Runs before each ssh. */
  readonly refreshIdentity?: Effect.Effect<void>;
  /** This desktop's own remote access settings, which a remote without any can copy. */
  readonly remoteAccessSettings?: Effect.Effect<SshPairing.RemoteAccessSettings | null>;
}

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
  const { sshDirectory, refreshIdentity = Effect.void } = options;
  const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
  const runtimeContext = yield* Effect.context<DesktopSshEnvironmentRuntimeServices>();
  const passwordPrompt = SshAuth.SshPasswordPrompt.of(makePasswordPrompt(prompts));
  const confirmSetup = yield* makeConfirmSetup;
  // A window that asks for many pairings at once could otherwise queue a dialog for each.
  const onePairing = yield* Semaphore.make(1);

  return DesktopSshEnvironment.of({
    discoverHosts: Effect.fn("desktop.ssh.discoverHosts")(function* (input) {
      return yield* discoverSshHosts({
        ...input,
        ...(sshDirectory === undefined ? {} : { sshDirectory }),
      });
    }, Effect.provide(runtimeContext)),
    resolveHost: Effect.fn("desktop.ssh.resolveHost")(function* (alias) {
      yield* refreshIdentity;
      return yield* resolveSshTarget(alias.trim());
    }, Effect.provide(runtimeContext)),
    pairEnvironment: Effect.fn("desktop.ssh.pairEnvironment")(
      function* ({ target, label }) {
        yield* refreshIdentity;
        const outcome = yield* SshPairing.pairOverSsh(target, {
          secrets: new Map(),
          local: yield* options.remoteAccessSettings ?? Effect.succeed(null),
          label,
          knownHosts: options.knownHosts,
          confirmSetup,
        });
        return outcome.type === "desktop-not-set-up"
          ? { ...outcome, canSetUpDesktop: options.remoteAccessSettings !== undefined }
          : outcome;
      },
      onePairing.withPermitsIfAvailable(1),
      Effect.map(Option.getOrElse(() => ({ type: "busy" as const }))),
      Effect.provideService(SshAuth.SshPasswordPrompt, passwordPrompt),
      Effect.provide(runtimeContext),
    ),
  });
});

export const layer = (options: DesktopSshEnvironmentLayerOptions = {}) =>
  Layer.effect(DesktopSshEnvironment, make(options)).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SshClientArgs, options.clientArgs ?? []),
        Layer.succeed(SshAuth.SshAskpassDirectory, options.sshDirectory),
      ),
    ),
  );
