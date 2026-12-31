// oxlint-disable effecttsgo/node-builtin-import -- the SDK takes Node streams for the CLI's stdio.
/**
 * How a VM thread's Claude runs: the CLI is spawned in the thread's VM, sees only an allowlisted
 * environment, and the host reads its state from a transcript mirror pulled out of the guest.
 */
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";
import type {
  Settings as ClaudeSdkSettings,
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { VmId } from "@t3tools/contracts/vm";
import type { ProviderVmApiCredential } from "@t3tools/provider-core/server/driver";
import { VM_MCP_URL, vmUserMcpUrl } from "@t3tools/vm-firecracker/proxy";
import {
  VM_GUEST_CREDENTIAL_PLACEHOLDER,
  VM_GUEST_HOME,
  VM_GUEST_USER_PLUGINS,
  VM_GUEST_WORKSPACE,
  type VmHandle,
  type VmPersistentProcess,
  type VmProcess,
  vmGuestProxyEnv,
  VmRuntime,
  type VmSignal,
} from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import { VM_ATTACHMENTS_DIR, type VmAttachmentPaths } from "../../vm/VmAttachments.ts";
import { mayReplaceMirror } from "../../vm/VmHistory.ts";
import type { claudeMcpQueryOverrides, makeClaudeQueryOptions } from "./ClaudeAdapter.ts";

export const CLAUDE_VM_BINARY = "/usr/local/bin/claude";
/**
 * The guest CLI's command: the shell adds one `--plugin-dir` per plugin on the user config drive
 * the VM booted with, so the host needn't know which; a VM without the drive loads none.
 */
const claudeVmCommand = (command: string, args: ReadonlyArray<string>) => [
  "/bin/sh",
  "-c",
  `cli=$1; shift; for dir in ${VM_GUEST_USER_PLUGINS}/*/; do [ -d "$dir" ] && set -- --plugin-dir "\${dir%/}" "$@"; done; exec "$cli" "$@"`,
  "claude",
  command,
  ...args,
];
const GUEST_CLAUDE_DIR = `${VM_GUEST_HOME}/.claude`;

/** Which placeholder the guest CLI sends: it must match the credential the proxy injects. */
export type ClaudeVmGuestAuth = Extract<ProviderVmApiCredential["type"], "oauth" | "apiKey">;

/** Where a VM thread's Claude runs: its VM comes from `VmRuntime` and `VmThreadWorkspace`. */
export interface ClaudeVmExecution {
  readonly threadId: ThreadId;
  readonly vmId: VmId;
  /** The guest folder it runs in. */
  readonly folder: string;
  /** Host copy of the guest's `~/.claude` (`projects/`, `tasks/`). Its content is untrusted. */
  readonly mirrorDir: string;
  readonly guestAuth: ClaudeVmGuestAuth;
}

/** A subagent's transcripts in the mirror. Claude names a session's folder by the one it runs in. */
export const claudeVmSubagentsPath = (
  { folder }: Pick<ClaudeVmExecution, "folder">,
  sessionId: string,
) => `projects/${folder.replaceAll(/[^A-Za-z0-9]/gu, "-")}/${sessionId}/subagents`;

const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Claude names sessions by UUID. The host builds mirror paths from them, so a guest's must be one. */
export const isClaudeVmSessionId = (value: string) => CLAUDE_SESSION_ID.test(value);

/** Variables T3 sets for a Claude run that mean the same in the guest. Nothing else crosses. */
const PASSED_THROUGH = [
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  AGENT_THREAD_ENV,
  "CLAUDE_CODE_RESUME_INTERRUPTED_TURN",
  "CLAUDE_CODE_RESUME_REASON",
  "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "MCP_CONNECTION_NONBLOCKING",
] as const;

/** The guest CLI's whole environment, added to the VM's base HOME, PATH and LANG. */
export function claudeVmEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  execution: Pick<ClaudeVmExecution, "threadId" | "vmId" | "guestAuth">,
): Record<string, string> & {
  readonly [AGENT_THREAD_ENV]: ThreadId;
  readonly CLAUDE_CODE_TASK_LIST_ID: string;
  readonly CLAUDE_CODE_STARTUP_FAILURE_RESULTS: string;
} {
  const passed: Record<string, string> = {};
  for (const name of PASSED_THROUGH) {
    const value = environment[name];
    if (value !== undefined) passed[name] = value;
  }
  return {
    ...passed,
    ANTHROPIC_BASE_URL: "http://api.t3.internal",
    [AGENT_THREAD_ENV]: execution.threadId,
    // The host reads the thread's tasks from the mirror under this id.
    CLAUDE_CODE_TASK_LIST_ID: execution.threadId,
    CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
    [execution.guestAuth === "apiKey" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"]:
      VM_GUEST_CREDENTIAL_PLACEHOLDER,
    // Anything but the Messages API would be blocked and reported as a network notice.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    ...vmGuestProxyEnv(execution.threadId, execution.vmId),
  };
}

type ClaudeQueryOptionsInput = Parameters<typeof makeClaudeQueryOptions>[0];
type ClaudeMcpOverrides = ReturnType<typeof claudeMcpQueryOverrides>;
type ClaudeVmT3McpServer = { readonly name: string; readonly timeout: number };

/**
 * T3's server through the guest proxy, which adds the token, and each of the user's stdio servers
 * the session kept (those opted into VM threads) as its route there: they run on the host, so
 * neither their command nor their environment reaches the guest. HTTP servers never cross. A
 * session's servers pass here twice, so those routes are kept.
 */
const vmMcpServers = (
  mcpServers: ClaudeQueryOptionsInput["mcpServers"],
  t3McpServer: ClaudeVmT3McpServer,
): Pick<ClaudeQueryOptionsInput, "mcpServers"> => {
  if (mcpServers?.[t3McpServer.name] === undefined) return {};
  const user = Object.entries(mcpServers).flatMap(([name, server]) =>
    name !== t3McpServer.name &&
    (server.type === "stdio" || (server.type === "http" && server.url === vmUserMcpUrl(name)))
      ? [[name, { type: "http" as const, url: vmUserMcpUrl(name) }] as const]
      : [],
  );
  return {
    mcpServers: {
      ...Object.fromEntries(user),
      [t3McpServer.name]: { type: "http", url: VM_MCP_URL, timeout: t3McpServer.timeout },
    },
  };
};

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

/**
 * What a VM thread's CLI is built from. It is rebuilt, not filtered: guest paths and binary, no
 * launch arguments or files from the host, and T3's MCP server through the guest proxy without
 * its token. The user's MCP servers run on the host; the guest gets only routes to them.
 */
export function claudeVmQueryInput(
  input: ClaudeQueryOptionsInput,
  t3McpServer: ClaudeVmT3McpServer,
): ClaudeQueryOptionsInput {
  const {
    settings,
    sdkSettings,
    mcpServers,
    appendSystemPromptFileText: _hostFileText,
    toolSearchOverride: _hostToolSearch,
    claudeInChrome: _hostChrome,
    ...rest
  } = input;
  return {
    ...rest,
    settings: {
      ...(settings ?? DEFAULT_CLAUDE_SETTINGS),
      launchArgs: "",
      binaryPath: CLAUDE_VM_BINARY,
    },
    attachmentsDir: VM_ATTACHMENTS_DIR,
    // WebFetch's preflight calls api.anthropic.com directly, which a VM cannot reach.
    sdkSettings: {
      ...(typeof sdkSettings === "object" ? sdkSettings : {}),
      skipWebFetchPreflight: true,
    } as ClaudeSdkSettings,
    ...vmMcpServers(mcpServers, t3McpServer),
  };
}

/** A VM thread's MCP overrides: the token stays out, so rotating it keeps the live query. */
export function claudeVmMcpOverrides(
  overrides: ClaudeMcpOverrides,
  t3McpServer: ClaudeVmT3McpServer,
): ClaudeMcpOverrides {
  const { mcpServers, ...rest } = overrides;
  return { ...rest, ...vmMcpServers(mcpServers, t3McpServer) };
}

/**
 * What a VM thread's session uses in place of the adapter's readers of the host's Claude config.
 * Its CLI reads only the guest's own, so the host's launch arguments, settings files, skill
 * listing and task output must neither shape it nor reach it. The user's config reaches the guest
 * only as its read-only drive.
 */
export const claudeVmHostReads = {
  readClaudeLaunchArgSettings: () => Effect.undefined,
  // The guest's settings decide whether it runs in auto mode; the host's say nothing about why.
  autoModeDisabledBy: () => Effect.undefined,
  readClaudeAppendSystemPromptFile: () => Effect.undefined,
  resolveStartupSettings: () =>
    Effect.succeed({ toolSearchOverride: undefined, allowMcpRetry: false }),
  // The host's Chrome extension is not in the guest.
  resolveClaudeInChrome: () => Effect.succeed(false),
  resolveSubagentPromptCacheTtl: () => Effect.undefined,
  userInvocableSkills: () => Effect.succeed(new Map<string, never>()),
  routeModelCatalog: <Catalog>(catalog: Catalog) => Effect.succeed(catalog),
  claudeTaskOutputRoot: () => undefined,
  // Its task lists live in the guest, not this host's Claude home.
  adoptClaudeSessionTaskList: () => Effect.void,
};

/**
 * A message builder that copies the message's uploads into the guest first and names those
 * copies. It always passes guest paths, so a host path never stands in for a missing copy.
 */
export const withGuestAttachments =
  <
    Input extends {
      readonly attachments: ReadonlyArray<ChatAttachment>;
      readonly guestPaths?: ReadonlyMap<string, VmAttachmentPaths>;
    },
    A,
    E,
    R,
    StageError,
  >(
    build: (input: Input) => Effect.Effect<A, E, R>,
    stage: (
      attachments: ReadonlyArray<ChatAttachment>,
    ) => Effect.Effect<ReadonlyMap<string, VmAttachmentPaths> | undefined, StageError>,
  ) =>
  (input: Input): Effect.Effect<A, E | StageError, R> =>
    stage(input.attachments).pipe(
      Effect.flatMap((guestPaths) => build({ ...input, guestPaths: guestPaths ?? new Map() })),
    );

export class ClaudeVmMirrorPathError extends Schema.TaggedError<ClaudeVmMirrorPathError>()(
  "ClaudeVmMirrorPathError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "A transcript mirror path left the thread's mirror directory.";
  }
}

/**
 * Refreshes part of the mirror (a path under `~/.claude`) from the guest. A failed pull keeps the
 * previous copy, so readers see older state rather than none.
 */
export const syncClaudeVmMirror = Effect.fn("ClaudeVm.syncMirror")(
  function* (execution: ClaudeVmExecution, relativePath: string) {
    const path = yield* Path.Path;
    const hostPath = path.join(execution.mirrorDir, relativePath);
    const inMirror = path.relative(execution.mirrorDir, hostPath);
    if (inMirror === "" || inMirror.split(path.sep)[0] === ".." || path.isAbsolute(inMirror)) {
      return yield* new ClaudeVmMirrorPathError({ threadId: execution.threadId });
    }
    if (!(yield* mayReplaceMirror(execution.mirrorDir))) return;
    const handle = yield* (yield* VmRuntime).ensure(execution.vmId, { needs: "disk" });
    yield* handle.pull({ guestPath: `${GUEST_CLAUDE_DIR}/${inMirror}`, hostPath });
  },
  (effect, execution, relativePath) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.claude-vm-mirror-pull-failed", {
          threadId: execution.threadId,
          path: relativePath,
          cause,
        }),
      ),
    ),
);

type Listener = Parameters<NodeEvents.EventEmitter["on"]>[1];

// Guest and host are both Linux, so their signal numbers agree.
const signalName = (signal: number) =>
  (Object.entries(NodeOS.constants.signals) as ReadonlyArray<[NodeJS.Signals, number]>).find(
    ([, number]) => number === signal,
  )?.[0];

const vmSignal = (signal: NodeJS.Signals): VmSignal =>
  signal === "SIGKILL" || signal === "SIGINT" || signal === "SIGHUP" ? signal : "SIGTERM";

/**
 * The SDK's process contract over a guest process that outlives its VM's hibernations. Killing
 * with SIGKILL, or the SDK's abort after its grace period, ends the guest command's whole session.
 */
export function spawnClaudeInVm(input: {
  readonly handle: VmHandle;
  /** Set once the guest process started, for waking it and letting its VM hibernate. */
  readonly persistent: { current: VmPersistentProcess | undefined };
  readonly options: ClaudeSpawnOptions;
  readonly execution: Pick<ClaudeVmExecution, "threadId" | "vmId" | "guestAuth">;
  readonly onStderr: (text: string) => void;
  readonly onStderrClose: () => void;
  /** The guest CLI ended with its VM, which stopped before the CLI exited. */
  readonly onVmStopped: () => void;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
}): ClaudeSpawnedProcess {
  const stdin = new NodeStream.PassThrough();
  const stdout = new NodeStream.PassThrough();
  // Writes after the guest is gone must not become unhandled stream errors.
  stdin.on("error", () => {});
  stdout.on("error", () => {});
  const events = new NodeEvents.EventEmitter();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;
  let pendingSignal: VmSignal | undefined;
  let kill: VmProcess["kill"] | undefined;

  const run = Effect.scoped(
    Effect.gen(function* () {
      const guest = yield* input.handle.spawnPersistent({
        command: claudeVmCommand(input.options.command, input.options.args),
        env: claudeVmEnvironment(input.options.env, input.execution),
        cwd: input.options.cwd ?? VM_GUEST_WORKSPACE,
      });
      kill = guest.kill;
      input.persistent.current = guest;
      if (pendingSignal !== undefined) yield* guest.kill(pendingSignal).pipe(Effect.ignore);
      yield* Stream.fromAsyncIterable(stdin as AsyncIterable<Uint8Array>, (cause) => cause).pipe(
        Stream.run(guest.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* guest.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((text) => Effect.sync(() => input.onStderr(text))),
        Effect.ignore,
        Effect.ensuring(Effect.sync(input.onStderrClose)),
        Effect.forkScoped,
      );
      yield* guest.stdout.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => stdout.write(chunk))),
        Effect.ignore,
      );
      return yield* guest.exit;
    }),
  ).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        kill = undefined;
        stdout.end();
        if (Exit.isSuccess(exit)) {
          const { code, signal, lost } = exit.value;
          if (lost) input.onVmStopped();
          const name = signal === undefined ? undefined : signalName(signal);
          if (name !== undefined) {
            signalCode = name;
            events.emit("exit", null, name);
            return;
          }
          exitCode = code;
          events.emit("exit", code, null);
          return;
        }
        if (Exit.hasInterrupts(exit)) {
          signalCode = "SIGKILL";
          events.emit("exit", null, "SIGKILL");
          return;
        }
        input.onStderrClose();
        // The SDK takes a Node error; it keeps the VM's failure as its cause.
        events.emit(
          "error",
          new Error("Claude Code could not run in the thread's VM.", {
            cause: Cause.squash(exit.cause),
          }),
        );
        exitCode = 255;
        events.emit("exit", 255, null);
      }).pipe(
        Effect.andThen(
          Exit.isFailure(exit) && !Exit.hasInterrupts(exit)
            ? Effect.logWarning("orchestration-v2.claude-vm-spawn-failed", { cause: exit.cause })
            : Effect.void,
        ),
      ),
    ),
  );
  const fiber = input.runFork(run);
  const stop = () => void input.runFork(Fiber.interrupt(fiber));
  input.options.signal.addEventListener("abort", stop, { once: true });
  events.once("exit", () => input.options.signal.removeEventListener("abort", stop));

  const child = {
    stdin,
    stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill(signal: NodeJS.Signals) {
      if (exitCode !== null || signalCode !== null) return false;
      killed = true;
      if (signal === "SIGKILL") {
        stop();
        return true;
      }
      const target = vmSignal(signal);
      if (kill === undefined) pendingSignal = target;
      else void input.runFork(kill(target).pipe(Effect.ignore));
      return true;
    },
    on: (event: "exit" | "error", listener: Listener) => {
      events.on(event, listener);
    },
    once: (event: "exit" | "error", listener: Listener) => {
      events.once(event, listener);
    },
    off: (event: "exit" | "error", listener: Listener) => {
      events.off(event, listener);
    },
  };
  return child as ClaudeSpawnedProcess;
}
