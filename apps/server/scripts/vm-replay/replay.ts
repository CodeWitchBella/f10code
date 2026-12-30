/**
 * A free Claude for dev servers. The real CLI runs in the thread's VM, and the VM proxy answers
 * its API requests from `recordings.ts`. `vmReplay.ts` loads this file on dev servers run from
 * source, and server bundles hold none of it.
 */
import {
  type ProviderInstanceConfig,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { SDK_CLAUDE } from "../../src/vm/guestClaude.ts";
import { VM_REPLAY_INSTANCE_ID } from "../../src/vm/vmReplay.ts";
import { RECORDINGS } from "./recordings.ts";

export { makeAnswer } from "./player.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

export const instanceConfig: ProviderInstanceConfig = {
  driver: CLAUDE_DRIVER,
  displayName: "Replay in VM (dev)",
  // Only picks the placeholder the guest's CLI holds; an inherited token would pick another.
  environment: [
    { name: "ANTHROPIC_API_KEY", value: "replay", sensitive: false },
    { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "", sensitive: false },
  ],
  // The host must never run Claude for this instance, so its command can't exist.
  config: { binaryPath: "/nonexistent/replay-runs-only-in-vm-threads" },
};

/**
 * Claude's driver, except that the replay instance has a fixed status and only what runs a turn:
 * no credential, login, user config or anything else that reads the user's Claude home.
 */
export const withVmReplay = <R>(
  claude: AnyProviderDriver<R>,
): AnyProviderDriver<R | FileSystem.FileSystem> =>
  claude.driverKind !== CLAUDE_DRIVER
    ? claude
    : {
        ...claude,
        create: Effect.fn("VmReplay.create")(function* (input) {
          if (input.instanceId !== VM_REPLAY_INSTANCE_ID || !input.enabled) {
            return yield* claude.create(input);
          }
          // Created turned off, so nothing probes the host for a Claude.
          const instance = yield* claude.create({ ...input, enabled: false });
          const { message: _off, ...off } = yield* instance.snapshot.getSnapshot;
          const kvm = yield* (yield* FileSystem.FileSystem)
            .access("/dev/kvm", { readable: true, writable: true })
            .pipe(Effect.isSuccess);
          const snapshot = {
            ...off,
            enabled: true,
            installed: true,
            // The SDK's own Claude, so a CLI update can't change what a replay does.
            version: SDK_CLAUDE.version,
            ...(kvm
              ? { status: "ready" as const }
              : {
                  status: "error" as const,
                  message:
                    "Replay runs only in VM threads, which need KVM, and /dev/kvm is not available on this server.",
                }),
            auth: { status: "authenticated" as const, type: "apiKey", label: "No account" },
            setup: { canAuthenticate: false, canInstall: false },
            supportsVmIsolation: true,
            supportsTextGeneration: false,
            models: RECORDINGS.map(({ id, name }) => ({
              slug: id,
              name,
              isCustom: false,
              capabilities: {},
            })),
          };
          return {
            instanceId: instance.instanceId,
            driverKind: instance.driverKind,
            continuationIdentity: instance.continuationIdentity,
            displayName: instance.displayName,
            accentColor: instance.accentColor,
            orchestrationAdapter: instance.orchestrationAdapter,
            textGeneration: instance.textGeneration,
            ...(instance.vmTextGeneration === undefined
              ? {}
              : { vmTextGeneration: instance.vmTextGeneration }),
            enabled: true,
            snapshot: {
              ...instance.snapshot,
              getSnapshot: Effect.succeed(snapshot),
              isAwaitingFirstCheck: Effect.succeed(false),
              refresh: Effect.succeed(snapshot),
              refreshUsage: () => Effect.void,
              streamChanges: Stream.never,
            },
          } satisfies ProviderInstance;
        }),
      };
