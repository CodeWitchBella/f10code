/**
 * How a VM thread's ACP agent runs: in the thread's VM, or with a `VmLoginRecipe` in its instance's
 * login VM, from where T3 Code's tools reach the thread's. Upstream's registry adapter talks to it
 * through `AcpVmWire`. All else that would start an agent on the host is closed here.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpAdapterRuntimeInput } from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { buildCheckedAcpRegistrySnapshot } from "@t3tools/provider-acp-registry/server/driver";
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { AgentScope, AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { VM_MCP_URL, VM_WORK_MCP_URL, vmUserMcpUrl } from "@t3tools/vm-firecracker/proxy";
import {
  VM_GUEST_HOME,
  VM_GUEST_PROXY_ENV,
  type VmHandle,
  type VmPersistentProcess,
  VmRuntime,
  vmGuestProxyEnv,
} from "@t3tools/vm-firecracker/runtime";
import { OPENCODE_VERSION } from "@t3tools/vm-firecracker/opencode";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import { HOST_THREADS_REFUSED } from "../../hostThreads.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import { makeVmAgentProcess, vmAgentHandle } from "../../vm/VmAgentProcess.ts";
import { makeStageVmAttachments } from "../../vm/VmAttachments.ts";
import type { VmBackgroundCommands, VmCommandWakes } from "../../vm/VmBackgroundCommands.ts";
import { type VmLoginRecipe, VmLoginProcesses, VmLoginRecipes } from "../../vm/VmLoginAgents.ts";
import { VmAcpCommands } from "../../vm/vmAcpAgents.ts";
import {
  type VmThreadPlace,
  vmThreadPlace,
  VmThreadWorkspace,
} from "../../vm/VmThreadWorkspace.ts";
import { makeVmWorkTools } from "../../vm/VmWorkTools.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import { isTerminalRunStatus } from "../ThreadManagementService.ts";
import { makeAcpVmCommands, overrideRuntime } from "./AcpVmCommands.ts";
import { makeConfigurationLimit, MODELS } from "./AcpVmConfiguration.ts";
import {
  AcpVmForeignToolError,
  makeLoginToolCalls,
  T3_SERVER,
  USER_SERVER,
  WORK_SERVER,
} from "./AcpVmLoginTools.ts";
import {
  AcpVmOpenCodeDrive,
  isOpenCode,
  NO_REGISTRY_AGENT,
  OPENCODE_ICON_URL,
  openCodeRecipeFor,
  openCodeSettings,
} from "./AcpVmRegistry.ts";
import { makeAcpVmSignIn } from "./AcpVmSignIn.ts";
import { type GuestMcpServer, makeAcpVmWire } from "./AcpVmWire.ts";

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

/** Why an ACP agent can't do something in a VM thread, in words for its user. */
export class AcpVmRefusedError extends Schema.TaggedError<AcpVmRefusedError>()(
  "AcpVmRefusedError",
  {
    reason: Schema.Literals([
      "attachments",
      "broken",
      "crashed",
      "ended",
      "host",
      "missingThread",
      "noRecipe",
      "onHost",
      "removed",
      "signedOut",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "host":
        return HOST_THREADS_REFUSED;
      case "attachments":
        return "T3 Code could not copy this message's attachments into the thread's VM. Send the message again.";
      case "broken":
        return "The agent sent something that T3 Code can't take, or stopped reading what it gets, so it was ended. Send the message again.";
      case "crashed":
        return "The agent ended unexpectedly. Send the message again.";
      case "ended":
        return "The agent ended with this thread's VM. Send the message again.";
      case "missingThread":
        return "The thread that the agent should run for could not be found, so no VM was started for it.";
      case "noRecipe":
        return "This provider can't run its agent now. Look at it in Settings → Providers, then send the message again.";
      case "onHost":
        return "T3 Code runs ACP agents only in the VM of a thread, never on this computer.";
      case "removed":
        return "This provider was removed from T3 Code, which ended the turn. Choose another provider to go on.";
      case "signedOut":
        return "This provider was signed out, which ended the turn. Sign in again in Settings → Providers, then send the message again.";
    }
  }
}

/** Why the user's own action ended an agent. */
export type EndReason = "removed" | "signedOut";

/** What an open session has in its VM, which the adapter's runtime has no word for. */
interface AcpVmSession {
  /** Copies in the guest, by the host path that the adapter names. */
  readonly files: Map<string, string>;
  /** What an agent in a login VM left running in the thread's. */
  readonly commands: VmBackgroundCommands | undefined;
  /** Two while a new one takes over. */
  readonly processes: Set<{
    readonly sleep: Effect.Effect<void>;
    /** Has the adapter know of an agent that ended, so that it starts another one. */
    readonly noticeEnd: Effect.Effect<void>;
    /** Ends an agent whose session was opened with other MCP servers than the thread has now. */
    readonly dropOldServers: Effect.Effect<void>;
    /** Ends an agent at once, whose turn fails with the reason. */
    readonly endFor: (reason: EndReason) => Effect.Effect<void>;
  }>;
}

const processError = (method: "read" | "spawn" | "wake", description: string, cause?: unknown) =>
  PlatformError.systemError({
    _tag: "BadResource",
    module: "AcpVm",
    method,
    description,
    ...(cause === undefined ? {} : { cause }),
  });

const endedFor = (reason: EndReason | "crashed") => {
  const cause = new AcpVmRefusedError({ reason });
  return processError("read", cause.message, cause);
};

const brokenError = (cause: unknown) => {
  if (isForeignTool(cause)) return processError("read", cause.message, cause);
  const broken = new AcpVmRefusedError({ reason: "broken", cause });
  return processError("read", broken.message, broken);
};

const isForeignTool = Schema.is(AcpVmForeignToolError);

/** After this, a message goes to an ended agent and fails, as before its end was noticed. */
const NOTICE_END_TIMEOUT = "10 seconds";

/** How long the VM stays awake for the agent to answer a request that isn't work. */
const AWAKE_FOR_ANSWER = "10 seconds";

const RENEWS = 3;
/** Ends the session `$1`, but not while it renews its sign-in, which can't begin once it stands still. */
const endUnlessRenewing = (renewing: string) => `session=$1
# With what it started, which can have sessions of their own.
agent=$(ps -eo pid=,ppid=,sid= | awk -v session="$1" '{ parent[$1] = $2; of[$1] = $3 }
END { for (pid in parent) { for (up = pid; up > 1 && of[up] != session;) up = parent[up]; if (up > 1) print pid } }')
[ -n "$agent" ] || exit 1
kill -STOP $agent
trap 'kill -CONT $agent 2>/dev/null' EXIT
sleep 0.05
if ( ${renewing} ); then exit ${RENEWS}; fi
pkill -TERM -s "$session"
exit 0`;
/** One that takes longer to end is killed. OpenCode gives itself 10 seconds. */
const END_TIMEOUT = "5 seconds";
/** A renewal takes less than a second, unless nobody answers it. */
const RENEWAL_TIMEOUT = "5 seconds";

/** True once the agent was told to end, false while it may not. */
const endAgent = Effect.fn("AcpVm.endAgent")(function* (
  handle: VmHandle,
  process: VmPersistentProcess,
  renewing: string | undefined,
) {
  const pid = yield* process.pid;
  const code =
    renewing === undefined || pid === undefined
      ? undefined
      : yield* handle
          .exec({
            command: ["/bin/bash", "-c", endUnlessRenewing(renewing), "bash", String(pid)],
            cwd: VM_GUEST_HOME,
          })
          .pipe(
            Effect.map(({ exitCode }) => exitCode),
            Effect.orElseSucceed(() => undefined),
          );
  if (code === RENEWS) return false;
  if (code !== 0) yield* Effect.ignore(process.kill());
  return true;
});

/**
 * Keeps the VM awake for the agent's work and for each message to it. A VM that hibernated before
 * the answer would keep both sides waiting, since nothing else wakes it. With `end`, an agent that
 * nothing needs ends instead, and every message from then on fails.
 */
const keepAwake = Effect.fnUntraced(function* (
  process: VmPersistentProcess,
  end?: Effect.Effect<boolean>,
) {
  const scope = yield* Effect.scope;
  // It holds its VM from its start.
  let working = true;
  let asking = 0;
  const needed = () => working || asking > 0;
  let ended = false;
  const ending = Semaphore.makeUnsafe(1);
  const killed = Effect.as(Effect.ignore(process.kill()), true);
  const endNow = Effect.suspend(() => (ended ? Effect.succeed(true) : (end ?? killed))).pipe(
    Effect.tap((done) =>
      Effect.gen(function* () {
        if (ended || !done) return;
        ended = true;
        yield* Effect.ignore(process.kill("SIGKILL")).pipe(
          Effect.delay(END_TIMEOUT),
          Effect.forkIn(scope),
        );
      }),
    ),
  );
  const endWhenItCan = ending
    .withPermit(Effect.suspend(() => (needed() ? Effect.succeed(true) : endNow)))
    .pipe(
      Effect.repeat({ schedule: Schedule.spaced("1 second"), until: (done) => done }),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  const rest = Effect.suspend(() =>
    needed() ? Effect.void : end === undefined ? process.idle : endWhenItCan,
  );
  const endedWithin = (limit: Duration.Input) =>
    ending
      .withPermit(endNow)
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced("1 second"), until: (done) => done }),
        Effect.timeoutOption(limit),
        Effect.map(Option.isSome),
      );
  if (end !== undefined) {
    // Before the process, which its scope ends whatever it does. In a fiber, as no limit works in a finalizer's own.
    yield* Effect.addFinalizer(() =>
      Effect.flatMap(process.stillRuns, (runs) =>
        runs ? endedWithin(RENEWAL_TIMEOUT) : Effect.void,
      ).pipe(Effect.forkDetach, Effect.flatMap(Fiber.await)),
    );
  }
  return {
    /** Fails when the agent ended with its VM. */
    before: Effect.fnUntraced(function* (holds: boolean) {
      if (holds) {
        working = true;
      } else if (!working) {
        asking += 1;
        yield* Effect.sync(() => {
          asking -= 1;
        }).pipe(Effect.andThen(rest), Effect.delay(AWAKE_FOR_ANSWER), Effect.forkIn(scope));
      }
      // One that is being ended is ended by then, or goes on.
      yield* ending.withPermit(Effect.void);
      const alive =
        !ended &&
        (yield* process.wake.pipe(
          Effect.mapError((cause) => processError("wake", cause.message, cause)),
        ));
      if (!alive) {
        const ended = new AcpVmRefusedError({ reason: "ended" });
        return yield* processError("wake", ended.message, ended);
      }
    }),
    sleep: Effect.suspend(() => {
      working = false;
      return rest;
    }),
    /** Also one that is needed. Gives up, with false, on one that can't end for long. */
    end: endedWithin("30 seconds"),
  };
});

const encoder = new TextEncoder();
const bytes = (line: string) => encoder.encode(`${line}\n`);

/** The whole lines of a stream of chunks. A line that isn't complete waits for its rest. */
const makeLines = () => {
  const decoder = new TextDecoder();
  let rest: Array<string> = [];
  return (chunk: Uint8Array): ReadonlyArray<string> => {
    const [first = "", ...others] = decoder.decode(chunk, { stream: true }).split("\n");
    rest.push(first);
    if (others.length === 0) return [];
    const lines = [rest.join(""), ...others];
    rest = [lines.pop() ?? ""];
    return lines;
  };
};

/** Where an agent runs, and what it has there. */
interface AgentHome {
  readonly handle: VmHandle;
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** Where the process starts. */
  readonly startsIn: string;
  /** The folder its sessions are in. */
  readonly cwd: string;
  /** What its requests to every MCP server carry. */
  readonly mcpHeaders?: GuestMcpServer["headers"];
  readonly login?: Parameters<typeof makeAcpVmWire>[0]["login"] & {
    /** A line of the agent's, without the process's token. */
    readonly hideToken: (line: string) => string;
    readonly renewing?: string | undefined;
    /** The process has ended, and its token with it. */
    readonly end: Effect.Effect<void>;
  };
}

// Agents tell their model the folder they run in, so it is the project's path, though the project is in
// another VM. Threads share it, so nothing in it may matter: whatever was left there goes.
const IN_EMPTY_FOLDER =
  'mkdir -p "$1" && cd "$1" && find . -ignore_readdir_race -mindepth 1 -delete && shift';

// A renewed sign-in can be the only one that still works, and an agent's database says it is saved
// before it is on the disk. So a VM that is cut off loses a second, not half a minute.
const SAVE_EACH_SECOND = "(while kill -0 $$; do sync; sleep 1; done >/dev/null 2>&1 </dev/null &)";

const START_AT_LOGIN = `${IN_EMPTY_FOLDER} && ${SAVE_EACH_SECOND} && exec "$@"`;

/** A recipe's agent in its login VM, which takes `folder` for the project's. */
const loginHome = (
  handle: VmHandle,
  folder: string,
  command: ReadonlyArray<string>,
  recipe: VmLoginRecipe,
) => ({
  home: {
    handle,
    command: ["/bin/sh", "-c", START_AT_LOGIN, "sh", folder, ...(recipe.command ?? command)],
    env: { ...VM_GUEST_PROXY_ENV, ...recipe.env },
    startsIn: VM_GUEST_HOME,
    cwd: folder,
  },
  login: {
    calls: makeLoginToolCalls(recipe, folder),
    commands: recipe.commands,
    defaultMode: recipe.defaultMode,
    explain: recipe.explain,
    notice: recipe.notice,
  },
});

/** A process in the instance's login VM, with a token for this thread's tools and nothing else of it. */
const openLoginHome = Effect.fn("AcpVm.openLoginHome")(function* (
  instanceId: ProviderInstanceId,
  place: VmThreadPlace,
  command: ReadonlyArray<string>,
  recipe: VmLoginRecipe,
  commands: VmBackgroundCommands,
) {
  const work = yield* makeVmWorkTools(place, commands);
  const handle = yield* (yield* VmRuntime).loginVm(instanceId);
  const { token, end } = yield* (yield* VmLoginProcesses).start({
    instanceId,
    threadId: place.threadId,
    work: work.handler,
  });
  const { home, login } = loginHome(handle, place.folder, command, recipe);
  return {
    ...home,
    mcpHeaders: [{ name: "Authorization", value: `Bearer ${token}` }],
    login: {
      ...login,
      stopCalls: work.stopCalls,
      projectInstructions: work.projectInstructions,
      news: commands.news("prompt"),
      answered: commands.answered,
      renewing: recipe.renewing,
      // Its VM can end without a shutdown, and what an agent just wrote is on no disk yet.
      afterPrompt: handle.spawn({ command: ["sync"], cwd: VM_GUEST_HOME, env: {} }).pipe(
        Effect.flatMap(({ exit }) => exit),
        Effect.scoped,
        Effect.timeout("5 seconds"),
        Effect.ignore,
      ),
      hideToken: (line) => line.replaceAll(token, "(token)"),
      end: Effect.andThen(end, work.stopCalls),
    },
  } satisfies AgentHome;
});

/** The agent's process, whose messages go through `wire`. */
const guardedHandle = Effect.fn("AcpVm.guardedHandle")(function* (
  process: VmPersistentProcess,
  wire: ReturnType<typeof makeAcpVmWire>,
  awake: Effect.Success<ReturnType<typeof keepAwake>>,
  login: AgentHome["login"],
  endReason: () => EndReason | "crashed" = () => "crashed",
) {
  const guest = yield* makeVmAgentProcess(process, "The agent");
  /** Answers that the client gets from here in the agent's place. */
  const answers = yield* Queue.unbounded<Uint8Array>();
  const linesToGuest = makeLines();
  const linesToHost = makeLines();
  const toGuest = Effect.fnUntraced(function* (line: string) {
    const { on, back, holds } = yield* wire.toGuest(line);
    if (back !== undefined) yield* Queue.offer(answers, bytes(back));
    if (on === undefined) return;
    yield* awake.before(holds);
    yield* guest.send(bytes(on));
  });
  const toHost = Effect.fnUntraced(function* (line: string) {
    const { on, back } = yield* wire.toHost(login?.hideToken(line) ?? line);
    if (back !== undefined) yield* guest.send(bytes(back));
    // Again, since JSON can write the same text in another way.
    return on === undefined ? [] : [bytes(login?.hideToken(on) ?? on)];
  });
  const exited = Effect.mapError(guest.exitCode, brokenError);
  // Its code would have the user look for its output in the server's logs, where it isn't.
  const exitCode =
    login === undefined ? exited : Effect.flatMap(exited, () => Effect.fail(endedFor(endReason())));
  return vmAgentHandle({
    ...guest,
    // The host logs it, and this agent's can hold its sign-in.
    ...(login === undefined ? {} : { stderr: Stream.empty }),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code }) as const),
    stdin: Sink.forEach((chunk: Uint8Array) =>
      Effect.forEach(linesToGuest(chunk), toGuest, { discard: true }),
    ).pipe(Sink.mapEffect(() => guest.end)),
    stdout: guest.stdout.pipe(
      Stream.flatMap((chunk) => Stream.fromIterable(linesToHost(chunk))),
      Stream.mapEffect(toHost),
      Stream.flattenIterable,
      Stream.merge(Stream.fromQueue(answers), { haltStrategy: "left" }),
      Stream.mapError(brokenError),
    ),
  });
});

const makeOpenInVm = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  settings: AcpRegistrySettings,
  sessions: ReadonlyMap<ThreadId, AcpVmSession>,
) {
  const workspace = yield* VmThreadWorkspace;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const recipes = yield* VmLoginRecipes;
  const atLogin = recipes.get(instanceId) !== undefined;
  const runsCommand = (yield* VmAcpCommands) && hasCommand(settings);
  const command = [settings.commandPath, ...settings.commandArgs];
  return Effect.fn("AcpVm.makeRuntime")(
    function* (input: AcpAdapterRuntimeInput) {
      const threadId = (yield* AgentScopeThreadId) as ThreadId | undefined;
      if (input.runtimePolicy.isolation !== "vm") {
        return yield* new AcpVmRefusedError({ reason: "host" });
      }
      const thread = threadId === undefined ? null : yield* projections.findThread(threadId);
      const session = threadId === undefined ? undefined : sessions.get(threadId);
      if (thread === null || session === undefined) {
        return yield* new AcpVmRefusedError({ reason: "missingThread" });
      }
      const place = vmThreadPlace(thread);
      // As the instance's settings are now, which can be others than when the thread was opened.
      const recipe = recipes.get(instanceId);
      const { commands } = session;
      if (atLogin ? recipe === undefined || commands === undefined : !runsCommand) {
        return yield* new AcpVmRefusedError({ reason: "noRecipe" });
      }
      const handle = yield* workspace.prepare(place);
      const home: AgentHome =
        recipe === undefined || commands === undefined
          ? {
              handle,
              command,
              env: {
                [AGENT_THREAD_ENV]: place.threadId,
                ...vmGuestProxyEnv(place.threadId, place.vmId),
              },
              startsIn: place.folder,
              cwd: place.folder,
            }
          : yield* openLoginHome(instanceId, place, command, recipe, commands);
      const { login } = home;
      const wire = makeAcpVmWire({
        threadId: place.threadId,
        run: yield* randomUuidV4,
        ...(login === undefined ? {} : { login }),
        sharesGuest: (owner) =>
          projections.findThread(ThreadId.make(owner)).pipe(
            Effect.map(
              (found) =>
                found !== null &&
                (login === undefined
                  ? vmThreadPlace(found).vmId === place.vmId
                  : found.providerInstanceId === instanceId),
            ),
            Effect.orElseSucceed(() => false),
          ),
        cwd: home.cwd,
        files: session.files,
        // Only commands reach a guest, and the proxy asks about each when it is used.
        mcpServers: Effect.map(mcpSessions.read(place.threadId), (mcpSession) =>
          [
            ...(login === undefined ? [] : [{ name: WORK_SERVER, url: VM_WORK_MCP_URL }]),
            ...(mcpSession === undefined ? [] : [{ name: T3_SERVER, url: VM_MCP_URL }]),
            ...(mcpSession?.tools?.servers ?? []).flatMap(({ name, transport }) =>
              transport.type === "stdio"
                ? [
                    {
                      name: login === undefined ? name : USER_SERVER + name,
                      url: vmUserMcpUrl(name),
                    },
                  ]
                : [],
            ),
          ].map((server) =>
            home.mcpHeaders === undefined ? server : { ...server, headers: home.mcpHeaders },
          ),
        ),
      });
      const terminated = yield* Deferred.make<void>();
      // In the client's scope, which ends an agent whose connection failed.
      const spawn = Effect.gen(function* () {
        const process = yield* home.handle
          .spawnPersistent({ command: home.command, env: home.env, cwd: home.startsIn })
          .pipe(Effect.mapError((cause) => processError("spawn", cause.message, cause)));
        if (login !== undefined) {
          yield* Effect.addFinalizer(() => login.end);
          yield* process.exit.pipe(Effect.ignore, Effect.andThen(login.end), Effect.forkScoped);
        }
        // A login VM runs on for as long as any thread of its provider works, and would keep the agents
        // of all others in memory. The next message starts another one.
        const awake = yield* keepAwake(
          process,
          login && endAgent(home.handle, process, login.renewing),
        );
        let endReason: EndReason | "crashed" = "crashed";
        const noticed = Deferred.await(terminated).pipe(
          Effect.timeoutOption(NOTICE_END_TIMEOUT),
          Effect.asVoid,
        );
        const running = {
          sleep: awake.sleep,
          noticeEnd: awake.before(false).pipe(
            Effect.andThen(process.stillRuns),
            Effect.orElseSucceed(() => false),
            Effect.flatMap((runs) => (runs ? Effect.void : noticed)),
          ),
          dropOldServers: Effect.gen(function* () {
            if (!(yield* wire.hasOtherServers)) return;
            if (yield* awake.end) yield* noticed;
          }),
          endFor: (reason: EndReason) =>
            Effect.suspend(() => {
              endReason = reason;
              return Effect.ignore(process.kill("SIGKILL"));
            }).pipe(Effect.andThen(noticed)),
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => session.processes.add(running)),
          () => Effect.sync(() => session.processes.delete(running)),
        );
        return yield* guardedHandle(process, wire, awake, login, () => endReason);
      });
      const {
        runtimePolicy: _runtimePolicy,
        processEnvironment: _processEnvironment,
        extraRoots: _extraRoots,
        mcpServers: _mcpServers,
        acpMcpServers: _acpMcpServers,
        httpMcpServers: _httpMcpServers,
        ...options
      } = input;
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...options,
          onTermination: (error) =>
            options
              .onTermination(error)
              .pipe(Effect.ensuring(Deferred.succeed(terminated, undefined))),
          clientCapabilities: { ...options.clientCapabilities, plan: {} },
          cwd: place.folder,
          spawn: {
            command: settings.commandPath,
            args: settings.commandArgs,
            cwd: place.folder,
            env: {},
            shell: false,
          },
          customModels: readCustomModelEntries(settings.customModels).map(({ slug }) => slug),
        }).pipe(
          Layer.provide(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => spawn),
            ),
          ),
        ),
      ).pipe(
        // A scope of the host's would run the command itself.
        Effect.provideService(AgentScope, AgentScope.defaultValue()),
      );
      return Context.get(context, AcpSessionRuntime.AcpSessionRuntime);
    },
    Effect.mapError(
      (cause) => new EffectAcpErrors.AcpSpawnError({ command: settings.commandPath, cause }),
    ),
  );
});

type Adapter = ProviderAdapter.ProviderAdapter["Service"];

const hasCommand = (settings: AcpRegistrySettings) =>
  settings.source === "local" && settings.commandPath !== "";

const onHost = new AcpVmRefusedError({ reason: "onHost" });
const refuseAgent = () =>
  Effect.fail(
    new AcpRegistrySupport.AcpRegistryError({
      reason: "unsupported_platform",
      detail: onHost.message,
    }),
  );
const noIndex = () => Effect.succeed(false);
const noIndexToDrop = () => Effect.void;
/** Without looking for the command, which is one of the guest's. */
const inspectCommand = (settings: AcpRegistrySettings) =>
  Effect.succeed<AcpRegistrySupport.AcpRegistryInspection>(
    hasCommand(settings)
      ? { status: "ready", agentId: "", version: null, distribution: "local" }
      : { status: "unconfigured" },
  );

/** What upstream's driver starts its agents, installers and version checks with. */
const noHostProcesses = ChildProcessSpawner.make(() =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "AcpVm",
      method: "spawn",
      description: onHost.message,
    }),
  ),
);

/** Upstream's catalog finds, downloads and installs agents on the host. */
const noHostAgents = AcpRegistrySupport.AcpRegistryCatalog.of({
  search: refuseAgent,
  prepare: refuseAgent,
  resolve: refuseAgent,
  uninstallManagedBinary: refuseAgent,
  refreshIndex: noIndex,
  invalidateIndex: noIndexToDrop,
  inspect: inspectCommand,
});

/** Without looking for the command either. */
const commandToSpawn = (settings: AcpRegistrySettings) =>
  Effect.succeed<AcpRegistrySupport.ResolvedAcpRegistryAgent>({
    distribution: "local",
    spawn: { command: settings.commandPath, args: settings.commandArgs, shell: false },
  });
const guestCommand = AcpRegistrySupport.AcpRegistryCatalog.of({
  ...noHostAgents,
  resolve: commandToSpawn,
});

/** The adapter reads attachments on the host, and looks at paths that the agent names. */
const attachmentsOnly = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const refused = FileSystem.makeNoop({});
  const isAttachment = (file: string) => {
    const inside = path.relative(attachmentsDir, path.resolve(file));
    return inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside);
  };
  return FileSystem.makeNoop({
    readFile: (file) => (isAttachment(file) ? fileSystem : refused).readFile(file),
    stream: (file, options) => (isAttachment(file) ? fileSystem : refused).stream(file, options),
  });
});

const closedToHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noHostProcesses),
    Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, noHostAgents),
    Effect.provideService(HostProcess.Environment, {}),
  );

/** Upstream's adapter, with each session in its thread's VM. */
const makeAdapterInVm = Effect.fn("AcpVm.makeAdapter")(function* (
  instanceId: ProviderInstanceId,
  settings: AcpRegistrySettings,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const stageAttachments = yield* makeStageVmAttachments;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
  const { makeAcpRegistryAdapter } = yield* Effect.promise(
    () => import("@t3tools/provider-acp-registry/server/adapter"),
  );
  const sessions = new Map<ThreadId, AcpVmSession>();
  const recipe = (yield* VmLoginRecipes).get(instanceId);
  const wakes: VmCommandWakes = new Map();
  let serverStops = false;
  if (recipe !== undefined) {
    const onShutdownSignal = yield* HostProcess.OnShutdownSignal;
    yield* Effect.acquireRelease(
      Effect.sync(() => onShutdownSignal(() => (serverStops = true))),
      (off) => Effect.sync(off),
    );
  }
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const files = yield* attachmentsOnly;
  const coordinator = yield* Effect.serviceOption(
    AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
  );
  const limitFor = makeConfigurationLimit();
  const options = {
    instanceId,
    settings,
    environment: {},
    // It would start T3's MCP bridge, which no guest is told of.
    selfInvocation: { command: "", entrypoint: undefined },
    continuationRequests,
    nativeLogging: (threadId: ThreadId) =>
      makeNativeLogger({ nativeEventLogger, provider: ACP_DRIVER_KIND, threadId }),
    makeRuntime: yield* makeOpenInVm(instanceId, settings, sessions),
  };
  // What a session publishes doesn't say whose it is, so each thread gets an adapter of its own.
  const makeAdapter = (threadId?: ThreadId) =>
    makeAcpRegistryAdapter(options).pipe(
      Effect.provide(
        Option.isNone(coordinator) || threadId === undefined
          ? Context.empty()
          : Context.make(
              AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
              limitFor(threadId, coordinator.value),
            ),
      ),
      Effect.provideService(FileSystem.FileSystem, files),
      closedToHost,
    );
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof makeAdapter>>>();
  const adapter: Adapter = yield* makeAdapter();
  /** Until its turn says how it ended, which a session that closes before would put in its own words. */
  const turnsEnded = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("100 millis"),
        until: ({ runs }) =>
          !runs.some(({ status }) => status === "starting" || status === "running"),
      }),
      Effect.timeoutOption(NOTICE_END_TIMEOUT),
      Effect.ignore,
    );
  const endAgents = (reason: EndReason) =>
    Effect.suspend(
      () =>
        Effect.forEach(
          [...sessions].filter(([, { processes }]) => processes.size > 0),
          ([threadId, { processes }]) =>
            Effect.forEach([...processes], (process) => process.endFor(reason), {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.andThen(turnsEnded(threadId))),
          { concurrency: "unbounded", discard: true },
        ),
      // In a fiber, since no limit works where nothing can be interrupted, as in a sign-out.
    ).pipe(Effect.forkDetach, Effect.flatMap(Fiber.await), Effect.asVoid);
  const inVms = {
    ...adapter,
    openSession: Effect.fn("AcpVm.openSession")(function* (input) {
      const { driver } = adapter;
      const vmId = yield* Effect.gen(function* () {
        if (input.runtimePolicy.isolation !== "vm") {
          return yield* new AcpVmRefusedError({ reason: "host" });
        }
        const thread = yield* projections.findThread(input.threadId);
        if (thread === null) return yield* new AcpVmRefusedError({ reason: "missingThread" });
        return vmThreadPlace(thread).vmId;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      const background =
        recipe === undefined
          ? undefined
          : yield* makeAcpVmCommands({
              driver,
              input,
              vmId,
              wakes,
              continuationRequests,
              wakeEnded: (messageId) =>
                projections
                  .getThreadRecords(input.threadId, ["runs"], { runForMessageId: messageId })
                  .pipe(
                    Effect.map(({ runs }) =>
                      runs.some(({ status }) => isTerminalRunStatus(status)),
                    ),
                    Effect.orElseSucceed(() => false),
                  ),
              serverStops: () => serverStops,
            });
      const session: AcpVmSession = {
        files: new Map(),
        commands: background?.commands,
        processes: new Set(),
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => sessions.set(input.threadId, session)),
        () =>
          Effect.sync(() => {
            if (sessions.get(input.threadId) === session) sessions.delete(input.threadId);
          }),
      );
      const { openSession } = yield* makeAdapter(input.threadId).pipe(Effect.provide(context));
      const runtime = yield* openSession(input);
      const stage = (attachments: ReadonlyArray<ChatAttachment>) =>
        stageAttachments(vmId, attachments, session.files).pipe(
          Effect.mapError((cause) => new AcpVmRefusedError({ reason: "attachments", cause })),
        );
      // An agent's exit can reach the host long after its end, and until then a message waits for it.
      const noticeEnd = Effect.suspend(() =>
        Effect.forEach([...session.processes], (process) => process.noticeEnd, { discard: true }),
      );
      // An agent takes them only as it opens a session, so another one loads this session with them.
      const takeServers = Effect.gen(function* () {
        if (runtime.canResumeAfterRestart !== true) return;
        if (yield* runtime.hasPendingBackgroundWork ?? Effect.succeed(false)) return;
        yield* Effect.forEach([...session.processes], (process) => process.dropOldServers, {
          discard: true,
        });
      });
      const inVm: Partial<ProviderAdapter.ProviderAdapterSessionRuntime> = {
        resumeThread: (thread) => Effect.andThen(noticeEnd, runtime.resumeThread(thread)),
        startTurn: (turn) =>
          noticeEnd.pipe(
            Effect.andThen(takeServers),
            Effect.andThen(stage(turn.message.attachments)),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: turn.threadId,
                  providerThreadId: turn.providerThread.id,
                  runId: turn.runId,
                  cause,
                  refusedBeforePrompt: true,
                }),
            ),
            Effect.andThen(runtime.startTurn(turn)),
          ),
        steerTurn: (turn) =>
          stage(turn.message.attachments).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause,
                }),
            ),
            Effect.andThen(runtime.steerTurn(turn)),
          ),
        sleep: Effect.suspend(() =>
          Effect.forEach(session.processes, ({ sleep }) => sleep, { discard: true }),
        ),
      };
      const runs = overrideRuntime(runtime, inVm);
      return background === undefined ? runs : background.listIn(runs);
    }),
  } satisfies Adapter;
  return { adapter: inVms, endAgents };
});

const refuseText = (operation: string) => () =>
  Effect.fail(new TextGenerationError({ operation, detail: "ACP agents can't write texts yet." }));
const noTexts: ProviderTextGeneration = {
  generateTranscriptionPostProcessing: refuseText("generateTranscriptionPostProcessing"),
  generateCommitMessage: refuseText("generateCommitMessage"),
  generatePrContent: refuseText("generatePrContent"),
  generateBranchName: refuseText("generateBranchName"),
  generateThreadTitle: refuseText("generateThreadTitle"),
  generateReviewGuide: refuseText("generateReviewGuide"),
};

/** A folder in the login VM that no thread's project can have. */
const OWN_FOLDER = "/tmp/t3";
/** Instead of a thread's id, for sessions that are no thread's. */
const OWN_SESSIONS = ThreadId.make("t3");

/**
 * What T3 Code itself asks the agent of a login VM: titles, branch names, and to delete sessions. That
 * agent gets no MCP server, so it has no tools. One runs at a time.
 */
const makeOwnRuns = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  settings: AcpRegistrySettings,
  recipe: VmLoginRecipe,
) {
  const runtime = yield* VmRuntime;
  const turns = yield* Semaphore.make(1);
  const { makeAcpRegistryTextGeneration } = yield* Effect.promise(
    () => import("@t3tools/provider-acp-registry/server/textGeneration"),
  );
  const { deleteAcpRegistrySession, probeAcpRegistryConfiguration } = yield* Effect.promise(
    () => import("@t3tools/provider-acp-registry/server/probe"),
  );
  const command = [settings.commandPath, ...settings.commandArgs];
  const spawnFor = Effect.fnUntraced(function* (owner: ThreadId) {
    const handle = yield* runtime.loginVm(instanceId);
    const { home, login: known } = loginHome(handle, OWN_FOLDER, command, {
      ...recipe,
      env: { ...recipe.env, ...recipe.ownEnv },
    });
    const login = {
      ...known,
      stopCalls: Effect.void,
      projectInstructions: Effect.succeed(""),
      news: Effect.undefined,
      answered: () => Effect.void,
      afterPrompt: Effect.void,
      hideToken: (line: string) => line,
      end: Effect.void,
    };
    const wire = makeAcpVmWire({
      threadId: owner,
      run: yield* randomUuidV4,
      login,
      sharesGuest: () => Effect.succeed(false),
      cwd: home.cwd,
      files: new Map(),
      mcpServers: Effect.succeed([]),
    });
    const process = yield* handle.spawnPersistent({
      command: home.command,
      env: home.env,
      cwd: home.startsIn,
    });
    const awake = yield* keepAwake(process, endAgent(handle, process, recipe.renewing));
    return yield* guardedHandle(process, wire, awake, login);
  });
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof spawnFor>>>();
  const inLoginVm =
    (owner: ThreadId, turn: Effect.Effect<unknown, never, Scope.Scope> = Effect.void) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            turn.pipe(
              Effect.andThen(spawnFor(owner)),
              Effect.mapError((cause) => processError("spawn", cause.message, cause)),
              Effect.provide(Context.omit(Scope.Scope)(context)),
            ),
          ),
        ),
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, guestCommand),
        // A scope of the host's would run the command itself.
        Effect.provideService(AgentScope, AgentScope.defaultValue()),
      );
  const input = { instanceId, settings, environment: {} };
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // What gives up on its text also gives up its wait.
  const takeTurn = Effect.acquireRelease(turns.take(1), () => turns.release(1), {
    interruptible: true,
  });
  const inOwn = inLoginVm(OWN_SESSIONS, takeTurn);
  const texts = yield* inOwn(makeAcpRegistryTextGeneration(input));
  /** The models that the agent offers a new session, which it makes for that and deletes. */
  const models = Effect.gen(function* () {
    const probe = yield* inOwn(probeAcpRegistryConfiguration({ ...input, cwd: OWN_FOLDER }));
    const { models: found } = buildCheckedAcpRegistrySnapshot({
      instanceId,
      displayName: undefined,
      accentColor: undefined,
      continuationKey: "",
      settings,
      checkedAt: "",
      inspection: { status: "ready", agentId: "", version: null, distribution: "local" },
      probe,
    });
    return found.filter(({ isCustom }) => !isCustom).slice(0, MODELS);
  }).pipe(Effect.scoped, Effect.provideContext(files));
  const runs = {
    vmTextGeneration: () => ({
      ...noTexts,
      generateBranchName: (request) => inOwn(texts.generateBranchName(request)),
      generateThreadTitle: (request) => inOwn(texts.generateThreadTitle(request)),
    }),
    vmDeleteSessions: (threadId, sessionIds) =>
      Effect.forEach(
        sessionIds,
        (sessionId) => deleteAcpRegistrySession({ ...input, cwd: OWN_FOLDER, sessionId }),
        { discard: true },
        // Before it starts, so that the wait for a slow name isn't counted as the agent's.
      ).pipe(inLoginVm(threadId), (deletion) => turns.withPermit(deletion)),
  } satisfies Pick<ProviderInstance, "vmTextGeneration" | "vmDeleteSessions">;
  return { models, runs };
});

/**
 * What a VM thread may count on. Nothing asked the agent before its first session, whose models and
 * commands upstream's driver has added.
 */
const snapshotInVm = (snapshot: ServerProvider, runs: boolean, refusal: string): ServerProvider => {
  const {
    message: _message,
    nativeSessions: _nativeSessions,
    configurableProviders: _configurableProviders,
    ...rest
  } = snapshot;
  return {
    ...rest,
    installed: runs,
    auth: { status: "unknown", canLogout: false },
    setup: { canInstall: false, canAuthenticate: false },
    supportedRuntimeModes: ["full-access"],
    supportsTextGeneration: false,
    supportsVmIsolation: snapshot.enabled && runs,
    ...(!snapshot.enabled
      ? { status: "disabled" }
      : runs
        ? { status: "ready" }
        : {
            status: "error",
            message: refusal,
            availability: "unavailable",
            unavailableReason: refusal,
          }),
  };
};

const refusalOf = (settings: AcpRegistrySettings, commands: boolean) => {
  if (settings.source === "registry") return NO_REGISTRY_AGENT;
  return commands
    ? "Enter the command that starts the agent in the thread's VM."
    : "T3 Code can't run a command of your own as an agent in a VM yet.";
};

/** An OpenCode instance as it is known without starting its VM. */
const snapshotOfOpenCode = (
  snapshot: ServerProvider,
  {
    signedIn,
    models,
    checked,
  }: Effect.Success<Effect.Success<ReturnType<typeof makeAcpVmSignIn>>["state"]>,
  { freeModels, downloaded }: { readonly freeModels: boolean; readonly downloaded: boolean },
): ServerProvider => {
  const usable = signedIn.length > 0 || freeModels;
  const { message: _message, ...rest } = snapshotInVm(snapshot, true, "");
  // OpenCode's own choice, as upstream has it: a session's goes before the last look's.
  const current = [...snapshot.models, ...models].find(
    ({ slug, isDefault }) => isDefault === true && models.some((model) => model.slug === slug),
  )?.slug;
  return {
    ...rest,
    ...(OPENCODE_ICON_URL === null ? {} : { iconUrl: OPENCODE_ICON_URL }),
    version: OPENCODE_VERSION,
    // What is missing is downloaded by whatever needs it, so clients need not ask for it first.
    installed: true,
    auth:
      signedIn.length > 0
        ? {
            status: "authenticated",
            label: signedIn.map(({ name }) => name).join(", "),
            canLogout: true,
          }
        : // Signing out deletes what nobody could read, too.
          {
            status: freeModels || !checked ? "unknown" : "unauthenticated",
            canLogout: !checked,
          },
    // Also when it is off, as it can be signed out of.
    setup: { canInstall: false, canAuthenticate: true },
    supportsVmIsolation: snapshot.enabled && usable,
    // An agent that runs since before the last look can lack models, but knows more of those it has.
    models:
      models.length === 0
        ? usable
          ? snapshot.models
          : snapshot.models.filter(({ isCustom, slug }) => isCustom || slug === "default")
        : [
            ...models.map((model) => {
              const { isDefault: _either, ...known } =
                snapshot.models.find(({ slug }) => slug === model.slug) ?? model;
              return model.slug === current ? { ...known, isDefault: true } : known;
            }),
            ...snapshot.models.filter(
              ({ isCustom, slug }) => isCustom && !models.some((model) => model.slug === slug),
            ),
          ],
    ...(!snapshot.enabled || (usable && models.length > 0)
      ? {}
      : usable
        ? {
            message:
              "OpenCode's models aren't listed yet. If none appear, refresh the provider status.",
          }
        : {
            status: "warning",
            message: !checked
              ? "T3 Code can't tell whether OpenCode is signed in. Refresh the provider status, or sign out to delete a sign-in that may be there."
              : downloaded
                ? "Sign in to GitHub Copilot or ChatGPT, or add an API key, to use OpenCode."
                : "OpenCode isn't downloaded yet. Signing in downloads it.",
          }),
  };
};

type AcpVmDriverEnv =
  | AcpVmOpenCodeDrive
  | Exclude<
      Effect.Services<ReturnType<typeof makeAdapterInVm>>,
      ProjectionStore.ProjectionStoreV2 | Scope.Scope
    >
  | Layer.Services<typeof ProjectionStore.layer>;

/** The ACP registry's driver as VM threads need it. Other drivers stay as they are. */
export const withAcpVm = <R>(driver: AnyProviderDriver<R>): AnyProviderDriver<R | AcpVmDriverEnv> =>
  driver.driverKind !== ACP_DRIVER_KIND
    ? driver
    : {
        ...driver,
        create: Effect.fn("AcpVm.createDriver")(function* (input) {
          const { instanceId, enabled } = input;
          const saved: AcpRegistrySettings = { ...input.config, enabled };
          const openCode = isOpenCode(saved);
          const settings = openCode ? openCodeSettings(saved) : saved;
          const recipes = yield* VmLoginRecipes;
          if (openCode) {
            const { ensure } = yield* AcpVmOpenCodeDrive;
            yield* recipes.provide(instanceId, openCodeRecipeFor(saved, ensure));
          }
          const instance = yield* (
            driver
              // The instance's variables are for an agent on the host, and can hold secrets.
              .create({ ...input, config: settings, environment: [] })
              .pipe(closedToHost)
          );
          const { snapshot } = instance;
          const recipe = recipes.get(instanceId);
          const own =
            recipe === undefined ? undefined : yield* makeOwnRuns(instanceId, settings, recipe);
          const { adapter, endAgents } = yield* makeAdapterInVm(instanceId, settings).pipe(
            Effect.provide(ProjectionStore.layer),
          );
          const signIn =
            openCode && own !== undefined
              ? yield* makeAcpVmSignIn({
                  instanceId,
                  enabled,
                  freeModels: saved.freeModels,
                  models: own.models,
                  onChanged: instance.invalidateCaches ?? Effect.void,
                  endAgents: endAgents("signedOut"),
                })
              : undefined;
          const commands = yield* VmAcpCommands;
          const runs = recipe !== undefined || (commands && hasCommand(settings));
          const inVm = Effect.fnUntraced(function* (machine: ServerProvider) {
            if (signIn === undefined) {
              return snapshotInVm(machine, runs, refusalOf(saved, commands));
            }
            return snapshotOfOpenCode(machine, yield* signIn.state, {
              freeModels: saved.freeModels,
              downloaded: yield* signIn.isDownloaded,
            });
          });
          // Only what is known not to start or read anything on the host: upstream can add to it.
          return {
            instanceId: instance.instanceId,
            driverKind: instance.driverKind,
            continuationIdentity: instance.continuationIdentity,
            displayName: instance.displayName,
            accentColor: instance.accentColor,
            enabled: instance.enabled,
            ...(instance.invalidateCaches === undefined
              ? {}
              : { invalidateCaches: instance.invalidateCaches }),
            snapshot: {
              resolveMaintenance: snapshot.resolveMaintenance,
              applyUsageLimits: snapshot.applyUsageLimits,
              ...(snapshot.isAwaitingFirstCheck === undefined
                ? {}
                : { isAwaitingFirstCheck: snapshot.isAwaitingFirstCheck }),
              getSnapshot: Effect.flatMap(snapshot.getSnapshot, inVm),
              refresh: Effect.flatMap(snapshot.refresh, inVm),
              streamChanges: (signIn === undefined
                ? snapshot.streamChanges
                : Stream.merge(
                    snapshot.streamChanges,
                    Stream.mapEffect(signIn.changes, () => snapshot.getSnapshot),
                  )
              ).pipe(Stream.mapEffect(inVm)),
            },
            orchestrationAdapter: adapter,
            vmRemoveWith: (remove) => {
              const ended = Effect.andThen(endAgents("removed"), remove);
              return signIn?.removeWith(ended) ?? ended;
            },
            textGeneration: noTexts,
            ...own?.runs,
            ...(signIn === undefined
              ? {}
              : {
                  auth: signIn.auth,
                  refreshModels: signIn.refreshModels,
                  refreshModelsForUserOnly: true,
                }),
          };
        }),
      };
