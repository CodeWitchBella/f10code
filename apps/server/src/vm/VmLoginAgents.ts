// oxlint-disable effecttsgo/node-builtin-import -- a token is made at once, from the system's random source.
/**
 * Agents that run in a login VM: one VM per provider instance, which holds its sign-in and only runs
 * the agent, one process for each thread. All such a process may use of its thread it reaches over
 * MCP with a token of its own, since the VM doesn't say which thread is asking.
 */
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmLoginNetwork, VmUserMcpHandler } from "@t3tools/vm-firecracker/proxy";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** How one version of an agent is known to run with nothing but the tools that T3 Code gives it. */
export interface VmLoginRecipe {
  /** The squashfs with the agent's program, which its VM mounts at `/opt/claude`. */
  readonly drive: string;
  /** The hosts that its sign-in and models need. */
  readonly hosts: ReadonlyArray<string>;
  /** The MCP server and tool that an ACP tool call is for; undefined when it is for neither. */
  readonly toolOf: (
    call: Readonly<Record<string, unknown>>,
  ) => { readonly server: string; readonly tool: string } | undefined;
  /** A tool call for anything else ends the agent, since its own tools should all be off. */
  readonly endsOnOtherTools: boolean;
}

/** By provider instance. An agent without one runs in its thread's VM. */
export const VmLoginRecipes = Context.Reference<ReadonlyMap<string, VmLoginRecipe>>(
  "t3/vm/VmLoginRecipes",
  { defaultValue: () => new Map() },
);

interface LoginProcess {
  readonly instanceId: string;
  readonly threadId: ThreadId;
  readonly work: VmUserMcpHandler;
}

const makeProcesses = () => {
  const running = new Map<string, LoginProcess & { readonly ended: Deferred.Deferred<void> }>();
  return {
    /** Lets a process in, with the token it gives, until `end` or the end of the scope. */
    start: Effect.fn("VmLoginProcesses.start")(function* (process: LoginProcess) {
      const token = NodeCrypto.randomBytes(32).toString("hex");
      const ended = yield* Deferred.make<void>();
      const end = Effect.suspend(() => {
        running.delete(token);
        return Deferred.succeed(ended, undefined);
      }).pipe(Effect.asVoid);
      yield* Effect.acquireRelease(
        Effect.sync(() => running.set(token, { ...process, ended })),
        () => end,
      );
      return { token, end };
    }),
    find: (instanceId: string): VmLoginNetwork["process"] => {
      return (authorization) => {
        const token = /^Bearer (\S+)$/iu.exec(authorization ?? "")?.[1] ?? "";
        const process = running.get(token);
        return process?.instanceId === instanceId ? process : undefined;
      };
    },
    /** Waits for the end of a thread's processes; undefined when it has none. */
    ended: (threadId: ThreadId): Effect.Effect<void> | undefined => {
      const waits = [...running.values()].flatMap((process) =>
        process.threadId === threadId ? [Deferred.await(process.ended)] : [],
      );
      return waits.length === 0 ? undefined : Effect.all(waits, { discard: true });
    },
  };
};

/** The running ones, which the proxy finds by their tokens. */
export const VmLoginProcesses = Context.Reference<ReturnType<typeof makeProcesses>>(
  "t3/vm/VmLoginProcesses",
  { defaultValue: makeProcesses },
);
