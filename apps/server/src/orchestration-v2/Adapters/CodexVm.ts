/**
 * How a VM thread's Codex runs: `codex app-server` is spawned in the thread's VM behind upstream's
 * adapter, which talks to it as to one on the host. What the adapter sends is rebuilt here from
 * what a guest may have, since it is made for a program on the host: a thread's config there holds
 * T3's MCP token, the user's MCP commands and the workspace's variables.
 */
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { OrchestrationV2ProviderSession } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmId } from "@t3tools/contracts/vm";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { GUEST_CODEX_BINARY } from "@t3tools/vm-firecracker/codex";
import { VM_CODEX_CHATGPT_URL, VM_CODEX_OPENAI_URL } from "@t3tools/vm-firecracker/proxy";
import {
  VM_GUEST_CREDENTIAL_PLACEHOLDER,
  VM_GUEST_HOME,
  type VmCommandError,
  vmGuestProxyEnv,
  type VmPersistentProcess,
} from "@t3tools/vm-firecracker/runtime";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { HOST_THREADS_REFUSED, HostThreads } from "../../hostThreads.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import { vmThreadPlace, VmThreadWorkspace } from "../../vm/VmThreadWorkspace.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import {
  CODEX_DRIVER_KIND,
  type CodexAppServerClientFactoryShape,
  CodexAppServerClientFactory,
  type CodexAppServerClientOpenInput,
  layerAppServerClientFactory,
} from "./CodexAdapterSupport.ts";

const GUEST_CODEX_HOME = `${VM_GUEST_HOME}/.codex`;

/** Why Codex can't do something in a VM thread, in words for its user. */
export class CodexVmRefusedError extends Schema.TaggedError<CodexVmRefusedError>()(
  "CodexVmRefusedError",
  { reason: Schema.Literals(["attachments", "host"]) },
) {
  override get message(): string {
    return this.reason === "host"
      ? HOST_THREADS_REFUSED
      : "Codex can't open attachments in a VM thread yet. Remove the attachment and send the message again.";
  }
}

class CodexVmThreadMissingError extends Schema.TaggedError<CodexVmThreadMissingError>()(
  "CodexVmThreadMissingError",
  {},
) {
  override get message(): string {
    return "The thread that Codex should run for could not be found, so no VM was started for it.";
  }
}

/** The guest process behind an open session, which the adapter's runtime has no word for. */
interface CodexVmProcess {
  current: VmPersistentProcess | undefined;
}
const CodexVmSession = Context.Reference<CodexVmProcess | undefined>("t3/vm/CodexVmSession", {
  defaultValue: () => undefined,
});

const base64Url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
// Codex reads the plan and the expiry from a login's token without checking who signed it. It has no
// account id: Codex would put one in its requests, and the account is the host's to name.
const PLACEHOLDER_TOKEN = [
  base64Url({ alg: "none" }),
  base64Url({
    email: "vm@t3.internal",
    exp: Date.UTC(2100, 0) / 1000,
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "pro",
      chatgpt_user_id: VM_GUEST_CREDENTIAL_PLACEHOLDER,
    },
  }),
  base64Url(VM_GUEST_CREDENTIAL_PLACEHOLDER),
].join(".");
/** What the guest's Codex takes for a ChatGPT login. The host's proxy swaps in the real one. */
const PLACEHOLDER_LOGIN = JSON.stringify({
  auth_mode: "chatgpt",
  tokens: {
    id_token: PLACEHOLDER_TOKEN,
    access_token: PLACEHOLDER_TOKEN,
    refresh_token: VM_GUEST_CREDENTIAL_PLACEHOLDER,
  },
  last_refresh: "2100-01-01T00:00:00Z",
});

const tomlString = (value: string) => JSON.stringify(value);
const codexVmCommand = [
  GUEST_CODEX_BINARY,
  "app-server",
  ...Object.entries({
    openai_base_url: tomlString(VM_CODEX_OPENAI_URL),
    chatgpt_base_url: tomlString(VM_CODEX_CHATGPT_URL),
    // The adapter waits for a thread it unloads, by default for half an hour.
    thread_unload_delay_secs: "0",
    // Requests the proxy would refuse, and report in the thread.
    "analytics.enabled": "false",
    "feedback.enabled": "false",
    check_for_update_on_startup: "false",
  }).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
  // Both come from the ChatGPT account, through requests the proxy refuses.
  "--disable",
  "apps",
  "--disable",
  "plugins",
];

/** The guest app-server's whole environment, added to the VM's base HOME, PATH and LANG. */
const codexVmEnvironment = (threadId: ThreadId, vmId: VmId): Record<string, string> => ({
  CODEX_HOME: GUEST_CODEX_HOME,
  [AGENT_THREAD_ENV]: threadId,
  ...vmGuestProxyEnv(threadId, vmId),
});

/** What may reach the guest of the config upstream's adapter makes for a thread. */
const GUEST_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "tools.update_plan.enabled",
  "mcp_optional_startup_grace_ms",
  "features.concurrent_reasoning_summaries",
  "features.mcp_tool_list_changed",
  "features.async_compaction",
  "suppress_unstable_features_warning",
  "model_reasoning_effort",
  `shell_environment_policy.set.${AGENT_THREAD_ENV}`,
]);

const LOAD_PARAMS = [
  "threadId",
  "cwd",
  "model",
  "threadSource",
  "excludeTurns",
  "lastTurnId",
  "approvalPolicy",
  "approvalsReviewer",
  "sandbox",
  "config",
];
/**
 * What a guest is asked, and the parameters it gets. What is left out acts on a login
 * (`account/*`, `mcpServer/oauth/login`) or sends files to OpenAI (`feedback/upload`).
 */
const GUEST_REQUESTS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    initialize: ["clientInfo", "capabilities"],
    "config/read": ["cwd", "includeLayers"],
    "configRequirements/read": [],
    "config/mcpServer/reload": [],
    "skills/list": ["cwds"],
    "mcpServer/resource/read": ["threadId", "server", "uri"],
    "mcpServer/tool/call": ["threadId", "server", "tool", "arguments"],
    "mcpServerStatus/list": ["threadId", "serverName", "detail"],
    "thread/start": LOAD_PARAMS,
    "thread/resume": LOAD_PARAMS,
    "thread/fork": LOAD_PARAMS,
    "thread/archive": ["threadId"],
    "thread/backgroundTerminals/list": ["threadId", "cursor"],
    "thread/backgroundTerminals/terminate": ["threadId", "processId"],
    "thread/compact/start": ["threadId"],
    "thread/goal/clear": ["threadId"],
    "thread/goal/get": ["threadId"],
    "thread/goal/set": ["threadId", "objective", "status"],
    "thread/inject_items": ["threadId", "items"],
    "thread/list": ["archived", "includedThreadIds", "modelProviders", "useStateDbOnly", "limit"],
    "thread/name/set": ["threadId", "name"],
    "thread/read": ["threadId", "includeTurns"],
    "thread/revert": ["threadId", "beforeTurnId"],
    "thread/sample": ["threadId", "expectedTurnId", "turnTrigger", "prompt", "effort"],
    "thread/settings/update": ["threadId", "serviceTier"],
    "thread/turns/list": ["threadId", "cursor", "limit", "sortDirection", "itemsView"],
    "thread/unarchive": ["threadId"],
    "thread/unsubscribe": ["threadId"],
    "turn/interrupt": ["threadId", "turnId"],
    "turn/start": [
      "threadId",
      "input",
      "additionalContext",
      "cwd",
      "model",
      "summary",
      "approvalPolicy",
      "approvalsReviewer",
      "sandboxPolicy",
      "effort",
      "serviceTier",
      "cyberAccessProgram",
      "collaborationMode",
      "turnTrigger",
      "clientUserMessageId",
    ],
    "turn/steer": ["threadId", "expectedTurnId", "input", "clientUserMessageId"],
  }).map(([method, params]) => [method, new Set(params)]),
);
/** Work that the VM must stay awake for; the session's `sleep` lets go of it. */
const HOLDS_VM: ReadonlySet<string> = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
  "thread/compact/start",
  "thread/goal/set",
]);

const pickKeys = (value: object, keys: ReadonlySet<string>) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => keys.has(key)));

type Client = CodexClient.CodexAppServerClient["Service"];

const invalidRequest = (errorMessage: string) =>
  new CodexErrors.CodexAppServerRequestError({ code: -32600, errorMessage });

/**
 * An item of ChatGPT's apps, which are off in a guest. The host downloads what one of their sounds
 * links to, so a guest that made one up would have the host make a request for it.
 */
const isAppItem = (payload: unknown) =>
  Predicate.hasProperty(payload, "item") &&
  Predicate.hasProperty(payload.item, "server") &&
  payload.item.server === "codex_apps";

/** A client that asks a guest only what it may be asked, and with nothing of the host's in it. */
const guestClient = (client: Client, process: VmPersistentProcess): Client => {
  const guarded = Effect.fnUntraced(function* <A, E>(
    method: string,
    params: unknown,
    send: (params: unknown) => Effect.Effect<A, E>,
  ) {
    const allowed = GUEST_REQUESTS.get(method);
    if (allowed === undefined) {
      yield* Effect.logWarning("Codex in a VM was not sent a request it may not get", { method });
      return yield* CodexErrors.CodexAppServerRequestError.methodNotFound(method);
    }
    let guestParams = params;
    if (Predicate.isObject(params)) {
      const { config, ...picked } = pickKeys(params, allowed);
      const dropped = Object.keys(params).filter((key) => !allowed.has(key));
      if (dropped.length > 0) {
        yield* Effect.logWarning("Left parameters out of a request to Codex in a VM", {
          method,
          dropped,
        });
      }
      guestParams = Predicate.isObject(config)
        ? { ...picked, config: pickKeys(config, GUEST_CONFIG_KEYS) }
        : picked;
      // Any other kind of input can name a file on the host.
      if (
        allowed.has("input") &&
        !(
          Array.isArray(picked.input) &&
          picked.input.every(
            (item: unknown) => Predicate.hasProperty(item, "type") && item.type === "text",
          )
        )
      ) {
        return yield* invalidRequest("Codex takes only text in a VM thread.");
      }
    }
    if (HOLDS_VM.has(method)) {
      const awake = yield* process.wake.pipe(
        Effect.mapError(
          (cause) =>
            new CodexErrors.CodexAppServerTransportError({
              operation: "write-output-stream",
              cause,
            }),
        ),
      );
      if (!awake) return yield* invalidRequest("Codex ended with this thread's VM. Try again.");
    }
    return yield* send(guestParams);
  });
  return {
    ...client,
    request: (method, params) =>
      guarded(method, params, (guestParams) =>
        client.request(method, guestParams as typeof params),
      ),
    raw: {
      ...client.raw,
      request: (method, params) =>
        guarded(method, params, (guestParams) => client.raw.request(method, guestParams)),
    },
    handleServerNotification: (method, handler) =>
      // They would become the account's limits for every thread, and a guest can say anything.
      method === "account/rateLimits/updated"
        ? Effect.void
        : client.handleServerNotification(method, (payload) =>
            isAppItem(payload) ? Effect.void : handler(payload),
          ),
  };
};

const processError = (cause: VmCommandError) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "CodexVm",
    method: cause.operation,
    description: cause.message,
    cause,
  });

/**
 * What may wait for a guest that is slow to read, well above any prompt. The client answers every
 * request a guest makes, so one that never read its answers would fill the server's memory.
 */
const MAX_WAITING_INPUT_BYTES = 16 * 1024 * 1024;
/** The longest message a guest may send. The client holds each until its line ends. */
const MAX_OUTPUT_LINE_BYTES = 32 * 1024 * 1024;

const endedByLimit = (description: string) =>
  PlatformError.systemError({
    _tag: "InvalidData",
    module: "CodexVm",
    method: "limit",
    description,
  });

/**
 * The guest process as the protocol client takes one, ended once it passes either limit. The host
 * knows no process id for it.
 */
const processHandle = Effect.fn("CodexVm.processHandle")(function* (process: VmPersistentProcess) {
  const waiting = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const broken = yield* Deferred.make<never, PlatformError.PlatformError>();
  let waitingBytes = 0;
  yield* Stream.fromQueue(waiting).pipe(
    Stream.mapEffect((chunk) =>
      Effect.sync(() => {
        waitingBytes -= chunk.length;
        return chunk;
      }),
    ),
    Stream.run(process.stdin.pipe(Sink.mapError(processError))),
    Effect.catch((cause) => Deferred.fail(broken, cause)),
    Effect.forkScoped,
  );
  let lineBytes = 0;
  const exitCode = process.exitCode.pipe(
    Effect.map(ChildProcessSpawner.ExitCode),
    Effect.mapError(processError),
  );
  const stdout = process.stdout.pipe(
    Stream.mapError(processError),
    Stream.mapEffect((chunk) => {
      const newline = chunk.lastIndexOf(0x0a);
      lineBytes = newline === -1 ? lineBytes + chunk.length : chunk.length - newline - 1;
      return lineBytes > MAX_OUTPUT_LINE_BYTES
        ? Effect.fail(endedByLimit("Codex in this VM sent a message that is too long."))
        : Effect.succeed(chunk);
    }),
    Stream.interruptWhen(Deferred.await(broken)),
  );
  const stderr = process.stderr.pipe(Stream.mapError(processError));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(0),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code }) as const),
    isRunning: Effect.succeed(true),
    kill: () => process.kill().pipe(Effect.mapError(processError)),
    stdin: Sink.forEach((chunk: Uint8Array) => {
      if (waitingBytes > 0 && waitingBytes + chunk.length > MAX_WAITING_INPUT_BYTES) {
        return Queue.shutdown(waiting).pipe(
          Effect.andThen(
            Deferred.fail(broken, endedByLimit("Codex in this VM stopped reading what it gets.")),
          ),
          Effect.asVoid,
        );
      }
      waitingBytes += chunk.length;
      return Effect.asVoid(Queue.offer(waiting, chunk));
    }).pipe(Sink.mapEffect(() => Effect.asVoid(Queue.end(waiting)))),
    stdout,
    stderr,
    all: Stream.merge(stdout, stderr),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});

const openError = (input: CodexAppServerClientOpenInput, cause: unknown) =>
  new ProviderAdapter.ProviderAdapterOpenSessionError({
    driver: CODEX_DRIVER_KIND,
    providerSessionId: input.providerSessionId,
    cause,
  });

const makeOpenInVm = Effect.gen(function* () {
  const workspace = yield* VmThreadWorkspace;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  return Effect.fn("CodexVm.open")(
    function* (input: CodexAppServerClientOpenInput) {
      const thread = yield* projections.findThread(input.threadId);
      if (thread === null) return yield* new CodexVmThreadMissingError();
      const place = vmThreadPlace(thread);
      const handle = yield* workspace.prepare(place);
      yield* handle.copyIn({
        guestPath: `${GUEST_CODEX_HOME}/auth.json`,
        data: new TextEncoder().encode(PLACEHOLDER_LOGIN),
      });
      const process = yield* handle.spawnPersistent({
        command: codexVmCommand,
        env: codexVmEnvironment(place.threadId, place.vmId),
        cwd: place.folder,
      });
      const session = yield* CodexVmSession;
      if (session !== undefined) session.current = process;
      const { makeCodexAppServerProtocolLogger } = yield* Effect.promise(
        () => import("./CodexAdapter.ts"),
      );
      const logger = makeCodexAppServerProtocolLogger({
        nativeEventLogger,
        providerSessionId: input.providerSessionId,
      });
      const context = yield* Layer.build(
        CodexClient.layerChildProcess(
          yield* processHandle(process),
          logger === undefined ? {} : { logIncoming: true, logOutgoing: true, logger },
        ),
      );
      return guestClient(Context.get(context, CodexClient.CodexAppServerClient), process);
    },
    (effect, input) => effect.pipe(Effect.mapError((cause) => openError(input, cause))),
  );
});

/** Upstream's factory, except that a VM thread's app-server only ever starts in its VM. */
export const layerClientFactory = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const onHost = yield* CodexAppServerClientFactory;
    const openInVm = yield* makeOpenInVm;
    const hostThreads = yield* HostThreads;
    return CodexAppServerClientFactory.of({
      open: (input): ReturnType<CodexAppServerClientFactoryShape["open"]> =>
        input.runtimePolicy.isolation === "vm"
          ? openInVm(input)
          : hostThreads
            ? onHost.open(input)
            : Effect.fail(openError(input, new CodexVmRefusedError({ reason: "host" }))),
    });
  }),
).pipe(Layer.provide(Layer.merge(layerAppServerClientFactory, ProjectionStore.layer)));

/** On a host one app-server serves every thread of an instance. Here they can be in different VMs. */
const oneThread = (session: OrchestrationV2ProviderSession): OrchestrationV2ProviderSession => ({
  ...session,
  capabilities: capabilitiesInVm(session.capabilities),
});
const capabilitiesInVm = (
  capabilities: OrchestrationV2ProviderSession["capabilities"],
): OrchestrationV2ProviderSession["capabilities"] => ({
  ...capabilities,
  sessions: { ...capabilities.sessions, supportsMultipleProviderThreadsPerSession: false },
});

type Adapter = ProviderAdapter.ProviderAdapter["Service"];

const adapterInVm = (adapter: Adapter): Adapter => ({
  ...adapter,
  getCapabilities: () => Effect.map(adapter.getCapabilities(), capabilitiesInVm),
  openSession: Effect.fn("CodexVm.openSession")(function* (input) {
    const process: CodexVmProcess = { current: undefined };
    const runtime = yield* adapter
      .openSession(input)
      .pipe(Effect.provideService(CodexVmSession, process));
    return {
      ...runtime,
      startTurn: (turn) =>
        turn.message.attachments.length === 0
          ? runtime.startTurn(turn)
          : Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: CODEX_DRIVER_KIND,
                threadId: turn.threadId,
                providerThreadId: turn.providerThread.id,
                runId: turn.runId,
                cause: new CodexVmRefusedError({ reason: "attachments" }),
                refusedBeforePrompt: true,
              }),
            ),
      steerTurn: (turn) =>
        turn.message.attachments.length === 0
          ? runtime.steerTurn(turn)
          : Effect.fail(
              new ProviderAdapter.ProviderAdapterSteerRunError({
                driver: CODEX_DRIVER_KIND,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                cause: new CodexVmRefusedError({ reason: "attachments" }),
              }),
            ),
      get providerSession() {
        return oneThread(runtime.providerSession);
      },
      events: runtime.events.pipe(
        Stream.map((event): ProviderAdapterEvent =>
          event.type === "provider_session.updated"
            ? { ...event, providerSession: oneThread(event.providerSession) }
            : event,
        ),
      ),
      sleep: Effect.suspend(() => process.current?.idle ?? Effect.void),
    };
  }),
});

/** Codex's driver as VM threads need it. Other drivers stay as they are. */
export const withCodexVm = <R>(driver: AnyProviderDriver<R>): AnyProviderDriver<R> =>
  driver.driverKind !== CODEX_DRIVER_KIND
    ? driver
    : {
        ...driver,
        create: (input) =>
          Effect.map(driver.create(input), (instance) => ({
            ...instance,
            orchestrationAdapter: adapterInVm(instance.orchestrationAdapter),
          })),
      };
