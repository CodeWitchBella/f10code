// @effect-diagnostics nodeBuiltinImport:off -- the SDK takes Node streams for the CLI's stdio.
/**
 * How a VM thread's Claude runs: the CLI is spawned in the thread's VM, sees only an allowlisted
 * environment, and the host reads its state from a transcript mirror pulled out of the guest.
 */
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import type {
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type { ResolvedProviderInstanceEnvironment, ThreadId } from "@t3tools/contracts";
import { VM_GIT_REMOTE_URL } from "@t3tools/vm-firecracker/proxy";
import {
  threadDirectoryName,
  type VmHandle,
  type VmProcess,
  type VmRuntime,
  type VmSignal,
} from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";

const CLAUDE_VM_CWD = "/workspace";
export const CLAUDE_VM_BINARY = "/usr/local/bin/claude";
/** Outside the clone, so uploads never land in the project tree. */
export const CLAUDE_VM_ATTACHMENTS_DIR = "/home/agent/.t3/attachments";
const GUEST_CLAUDE_DIR = "/home/agent/.claude";
const GUEST_PROXY = "http://127.0.0.1:3128";
// The proxy replaces it with the instance's real credential; the guest never holds one.
const GUEST_CREDENTIAL_PLACEHOLDER = "t3-vm-placeholder";

/** Which placeholder the guest CLI sends: it must match the credential the proxy injects. */
export type ClaudeVmGuestAuth = "oauth" | "apiKey";

/**
 * The credential type the proxy injects for the instance (`ClaudeVmCredential`): its API key
 * unless it also has an OAuth token, which the probe then decides between.
 */
export function claudeVmGuestAuth(
  instanceEnvironment: ResolvedProviderInstanceEnvironment,
): ClaudeVmGuestAuth {
  const has = (name: string) =>
    (instanceEnvironment.find((variable) => variable.name === name)?.value.trim() ?? "") !== "";
  return has("ANTHROPIC_API_KEY") && !has("CLAUDE_CODE_OAUTH_TOKEN") ? "apiKey" : "oauth";
}

export interface ClaudeVmExecution {
  readonly threadId: ThreadId;
  readonly runtime: (typeof VmRuntime)["Service"];
  /** Host copy of the guest's `~/.claude` (`projects/`, `tasks/`). Its content is untrusted. */
  readonly mirrorDir: string;
  readonly guestAuth: ClaudeVmGuestAuth;
}

export const claudeVmMirrorDirectory = (path: Path.Path, mirrorsDir: string, threadId: ThreadId) =>
  path.join(mirrorsDir, threadDirectoryName(threadId));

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
  guestAuth: ClaudeVmGuestAuth,
): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const name of PASSED_THROUGH) {
    const value = environment[name];
    if (value !== undefined) passed[name] = value;
  }
  return {
    ...passed,
    ANTHROPIC_BASE_URL: "http://api.t3.internal",
    [guestAuth === "apiKey" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"]:
      GUEST_CREDENTIAL_PLACEHOLDER,
    // Anything but the Messages API would be blocked and reported as a network notice.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    HTTP_PROXY: GUEST_PROXY,
    HTTPS_PROXY: GUEST_PROXY,
    NO_PROXY: "localhost,127.0.0.1,::1",
  };
}

export class ClaudeVmPrepareError extends Schema.TaggedError<ClaudeVmPrepareError>()(
  "ClaudeVmPrepareError",
  {
    step: Schema.Literals(["no-branch", "clone", "transcripts"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.step) {
      case "no-branch":
        return "This VM thread has no branch to clone into its VM. Start a new VM thread.";
      case "clone":
        return "T3 Code could not clone the thread's branch into its VM. Check that the branch still exists in the project's repository, then send the message again.";
      case "transcripts":
        return "T3 Code could not copy this thread's Claude history into its VM. Send the message again.";
    }
  }
}

// Clones the thread branch on a fresh disk; its upstream is the git route, where pushes land.
const PROVISION_SCRIPT = [
  "set -e",
  'if [ ! -d /workspace/.git ]; then git clone --quiet --branch "$1" -- "$2" /workspace >&2; fi',
  '[ -z "$3" ] || git config --global user.name "$3"',
  '[ -z "$4" ] || git config --global user.email "$4"',
  `if [ -d ${GUEST_CLAUDE_DIR}/projects ]; then echo transcripts; fi`,
].join("\n");

/**
 * Boots the thread's VM and gets it ready for Claude: a fresh disk gets the clone, and the mirror
 * goes back into a guest that has no transcripts, so `--resume` works after its disk was deleted.
 */
export const prepareClaudeVm = Effect.fn("ClaudeVm.prepare")(function* (input: {
  readonly execution: ClaudeVmExecution;
  readonly branch: string | null;
  readonly gitIdentity: { readonly name: string | undefined; readonly email: string | undefined };
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const handle = yield* input.execution.runtime.ensure(input.execution.threadId);
  if (input.branch === null) return yield* new ClaudeVmPrepareError({ step: "no-branch" });
  const provisioned = yield* handle.exec({
    command: [
      "/bin/sh",
      "-c",
      PROVISION_SCRIPT,
      "sh",
      input.branch,
      VM_GIT_REMOTE_URL,
      input.gitIdentity.name ?? "",
      input.gitIdentity.email ?? "",
    ],
    cwd: "/home/agent",
  });
  if (provisioned.exitCode !== 0) {
    return yield* new ClaudeVmPrepareError({ step: "clone", cause: provisioned.stderr });
  }
  const mirrored = yield* fileSystem
    .exists(input.execution.mirrorDir)
    .pipe(Effect.orElseSucceed(() => false));
  if (mirrored && provisioned.stdout.trim() !== "transcripts") {
    yield* handle
      .copyInDirectory({ hostPath: input.execution.mirrorDir, guestPath: GUEST_CLAUDE_DIR })
      .pipe(Effect.mapError((cause) => new ClaudeVmPrepareError({ step: "transcripts", cause })));
  }
  return handle;
});

/**
 * Refreshes part of the mirror (a path under `~/.claude`) from the guest. A failed pull keeps the
 * previous copy, so readers see older state rather than none.
 */
export const syncClaudeVmMirror = Effect.fn("ClaudeVm.syncMirror")(
  function* (execution: ClaudeVmExecution, relativePath: string) {
    const path = yield* Path.Path;
    const handle = yield* execution.runtime.ensure(execution.threadId);
    yield* handle
      .pull({
        guestPath: `${GUEST_CLAUDE_DIR}/${relativePath}`,
        hostPath: path.join(execution.mirrorDir, relativePath),
      })
      .pipe(
        Effect.catchTags({
          VmPullError: (error) =>
            error.reason === "guest-path-missing" ? Effect.void : Effect.fail(error),
        }),
      );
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

const vmSignal = (signal: NodeJS.Signals): VmSignal =>
  signal === "SIGKILL" || signal === "SIGINT" || signal === "SIGHUP" ? signal : "SIGTERM";

/**
 * The SDK's process contract over a guest process. Killing with SIGKILL, or the SDK's abort
 * after its grace period, ends the guest command's whole session.
 */
export function spawnClaudeInVm(input: {
  readonly handle: VmHandle;
  readonly options: ClaudeSpawnOptions;
  readonly guestAuth: ClaudeVmGuestAuth;
  readonly onStderr: (text: string) => void;
  readonly onStderrClose: () => void;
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
      const guest = yield* input.handle.spawn({
        command: [input.options.command, ...input.options.args],
        env: claudeVmEnvironment(input.options.env, input.guestAuth),
        cwd: input.options.cwd ?? CLAUDE_VM_CWD,
      });
      kill = guest.kill;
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
      return yield* guest.exitCode;
    }),
  ).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        kill = undefined;
        stdout.end();
        if (Exit.isSuccess(exit)) {
          exitCode = exit.value;
          events.emit("exit", exit.value, null);
          return;
        }
        if (Exit.hasInterrupts(exit)) {
          signalCode = "SIGKILL";
          events.emit("exit", null, "SIGKILL");
          return;
        }
        input.onStderrClose();
        events.emit("error", new Error("Claude Code could not run in the thread's VM."));
        exitCode = 255;
        events.emit("exit", 255, null);
      }),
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
