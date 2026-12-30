import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { EnvironmentRpcInput } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";

/** What `createServerEnvironmentAtoms` offers for the server's VMs and sandbox. */
export function createVmHostAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const getSshKey = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:get-ssh-key",
    tag: WS_METHODS.serverGetSshKey,
    concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
  });

  return {
    getSshKey,
    removeVmSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:remove-vm-setup",
      tag: WS_METHODS.serverRemoveVmSetup,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    /** A sandboxed server's own SSH key, made on first read, and the host agent opt-in. */
    sshKey: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:ssh-key",
      idleTtlMs: 0,
      // Guarded: the read goes through the command, which checks this client's scopes.
      execute: Effect.fnUntraced(function* (
        input: EnvironmentRpcInput<typeof WS_METHODS.serverGetSshKey>,
      ) {
        const registry = yield* AtomRegistry.AtomRegistry;
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        return yield* getSshKey.run(registry, {
          environmentId: supervisor.target.environmentId,
          input,
        });
      }),
    }),
  };
}
