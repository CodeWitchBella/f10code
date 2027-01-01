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
import * as Schema from "effect/Schema";

export class VmLoginAgentUnavailableError extends Schema.TaggedError<VmLoginAgentUnavailableError>()(
  "VmLoginAgentUnavailableError",
  { program: Schema.String, version: Schema.String, step: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    const name = `${this.program} ${this.version}`;
    switch (this.step) {
      case "checksum":
        return `${name} from github.com doesn't match the checksum T3 Code has for it, so T3 Code won't run it. Try again later.`;
      case "download":
        return `T3 Code could not download ${name}. Check that this server can reach github.com, then try again.`;
      default:
        return `T3 Code could not prepare ${name}. Check that the disk of the T3 Code host has space left, then try again.`;
    }
  }
}

/** How one version of an agent is known to run with nothing but the tools that T3 Code gives it. */
export interface VmLoginRecipe {
  /** Which agent this is, as all ACP agents share a driver. */
  readonly agent: string;
  /** The squashfs with the agent's program, which its VM mounts at `/opt/claude`. Made when it is missing. */
  readonly drive: Effect.Effect<string, VmLoginAgentUnavailableError>;
  /** The hosts that its sign-in and models need. */
  readonly hosts: ReadonlyArray<string>;
  /** What starts it, instead of the instance's command. */
  readonly command?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** Added for T3 Code's own runs, such as for a title, so that the agent has no tool at all in them. */
  readonly ownEnv?: Readonly<Record<string, string>>;
  /**
   * The MCP server and tool that an ACP tool call is for. Undefined ends the agent, since its own
   * tools should all be off.
   */
  readonly toolOf: (
    call: Readonly<Record<string, unknown>>,
  ) => { readonly server: string; readonly tool: string } | undefined;
  /**
   * Whether a failed call's answer says that the agent has no such tool, so that nothing ran. Models
   * make such calls up. Only for an agent that says `in_progress` before a tool starts. Without it,
   * the first word of one ends the agent.
   */
  readonly neverRan?: (answer: string) => boolean;
  /**
   * Shell that succeeds while one of the processes `$agent`, which stand still, is renewing the sign-in.
   * Ended then, it could lose the only token that still works.
   */
  readonly renewing?: string;
  /** Its commands that end with their turn. All others are refused; without it, none is. */
  readonly commands?: ReadonlySet<string>;
  /** The mode of a new session, which one that is opened again goes back to. */
  readonly defaultMode?: string;
  /** An error of the agent's in words for its user, where its own don't do. */
  readonly explain?: (error: {
    readonly code: unknown;
    readonly message: string;
    readonly data: Readonly<Record<string, unknown>>;
  }) => string | undefined;
  /** What a session update says that its user should read, where T3 Code would drop it. */
  readonly notice?: (update: Readonly<Record<string, unknown>>) => string | undefined;
}

/** Recipes by provider instance. Those in `fixed` win over what an instance's settings ask for. */
export const makeVmLoginRecipes = (fixed: ReadonlyMap<string, VmLoginRecipe> = new Map()) => {
  const ofSettings = new Map<string, VmLoginRecipe>();
  return {
    get: (instanceId: string) => fixed.get(instanceId) ?? ofSettings.get(instanceId),
    /** For as long as the scope. An instance whose settings changed can be made before the old one ends. */
    provide: (instanceId: string, recipe: VmLoginRecipe) =>
      Effect.acquireRelease(
        Effect.sync(() => ofSettings.set(instanceId, recipe)),
        () =>
          Effect.sync(() => {
            if (ofSettings.get(instanceId) === recipe) ofSettings.delete(instanceId);
          }),
      ),
  };
};

/** The ACP driver fills it from the settings of its instances, and all else asks it at each use. */
export const VmLoginRecipes = Context.Reference<ReturnType<typeof makeVmLoginRecipes>>(
  "t3/vm/VmLoginRecipes",
  { defaultValue: () => makeVmLoginRecipes() },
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
