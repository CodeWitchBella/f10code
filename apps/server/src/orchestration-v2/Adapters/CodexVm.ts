/**
 * How a VM thread's Codex runs: `codex app-server` is spawned in the thread's VM behind upstream's
 * adapter, which talks to it as to one on the host. What the adapter sends is rebuilt here from
 * what a guest may have, since it is made for a program on the host: a thread's config there holds
 * T3's MCP token, the user's MCP commands and the workspace's variables.
 */
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { OrchestrationV2ProviderSession } from "@t3tools/contracts/orchestrationV2";
import type { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type { ServerProvider } from "@t3tools/contracts/server";
import { GUEST_CODEX_BINARY } from "@t3tools/vm-firecracker/codex";
import {
  type VmCommandError,
  type VmPersistentProcess,
  VmRuntime,
} from "@t3tools/vm-firecracker/runtime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeCodexVmTextGeneration } from "../../textGeneration/CodexVmTextGeneration.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { HostThreads } from "../../hostThreads.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import {
  codexHostEnvironment,
  codexLoginProblem,
  codexSnapshotInVm,
  makeHostCodexSpawner,
  withProjectSkills,
} from "../../provider/Drivers/CodexVmHost.ts";
import { HostLoginRenewal } from "../../provider/Drivers/CodexVmCredential.ts";
import { stageVmAttachment } from "../../vm/VmAttachments.ts";
import { makeSaveCodexHistory } from "../../vm/VmHistory.ts";
import { vmThreadPlace, VmThreadWorkspace } from "../../vm/VmThreadWorkspace.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import {
  CODEX_DRIVER_KIND,
  type CodexAppServerClientFactoryShape,
  CodexAppServerClientFactory,
  type CodexAppServerClientOpenInput,
  enabledSkillNames,
  layerAppServerClientFactory,
} from "./CodexAdapterSupport.ts";
import {
  CodexVmRefusedError,
  GUEST_CODEX_HOME,
  guestAuthJson,
  guestCodexConfigArgs,
  guestCodexEnvironment,
  type GuestLogin,
  hostLogin,
} from "./CodexVmLogin.ts";
import { guestAdditionalContext, guestConfig, pickKeys } from "./CodexVmConfig.ts";

class CodexVmThreadMissingError extends Schema.TaggedError<CodexVmThreadMissingError>()(
  "CodexVmThreadMissingError",
  {},
) {
  override get message(): string {
    return "The thread that Codex should run for could not be found, so no VM was started for it.";
  }
}

/** What an open session has in its VM, which the adapter's runtime has no word for. */
interface CodexVmSessionState {
  /** The kind of login the host has for this instance now. */
  readonly hostLogin: Effect.Effect<GuestLogin, CodexVmRefusedError>;
  /** What its Codex last said it has. Upstream keeps them by folder, which every VM has the same. */
  skillNames?: ReadonlySet<string>;
  started:
    | {
        readonly process: VmPersistentProcess;
        readonly login: GuestLogin;
        /** Copies a message's files into the guest, whose requests then name those copies. */
        readonly stage: (
          attachments: ReadonlyArray<ChatAttachment>,
        ) => Effect.Effect<void, CodexVmRefusedError>;
        /** The thread was loaded with other MCP servers of the user's than it may use now. */
        readonly hasOtherServers: Effect.Effect<boolean>;
        /** Ends Codex, so that `hasEnded` waits for that. */
        readonly end: Effect.Effect<void>;
        /** Whether its Codex ended, also before the guest's word of it arrives here. */
        readonly hasEnded: Effect.Effect<boolean>;
        /** Lets the VM hibernate once Codex has answered everything. */
        readonly sleep: Effect.Effect<void>;
      }
    | undefined;
}
export const CodexVmSession = Context.Reference<CodexVmSessionState>("t3/vm/CodexVmSession", {
  // `adapterInVm` provides each session's own. Without one, no Codex starts.
  defaultValue: () => ({
    hostLogin: Effect.suspend(() => new CodexVmRefusedError({ reason: "signedOut" })),
    started: undefined,
  }),
});

const codexVmCommand = (login: GuestLogin) => [
  GUEST_CODEX_BINARY,
  "app-server",
  ...guestCodexConfigArgs(login),
  // The adapter waits for a thread it unloads, by default for half an hour.
  "-c",
  "thread_unload_delay_secs=0",
];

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
/** Requests that start work: the VM stays awake after the answer, until the session's `sleep`. */
const HOLDS_VM: ReadonlySet<string> = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
  "thread/compact/start",
  "thread/goal/set",
]);

const invalidRequest = (errorMessage: string) =>
  new CodexErrors.CodexAppServerRequestError({ code: -32600, errorMessage });

/** So that the few requests of one step, like a rewind, need only one wake. */
const AWAKE_AFTER_REQUEST = "2 seconds";

/**
 * Keeps the VM awake for Codex's work and for each request. A VM that hibernated before the answer
 * would keep both sides waiting, since nothing else wakes it.
 */
const keepAwake = Effect.fnUntraced(function* (process: VmPersistentProcess) {
  const scope = yield* Effect.scope;
  // It holds its VM from its start.
  let working = true;
  let asking = 0;
  const rest = Effect.suspend(() => (working || asking > 0 ? Effect.void : process.idle));
  return {
    during: <A, E, R>(method: string, ask: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          asking += 1;
          if (HOLDS_VM.has(method)) working = true;
        }),
        () =>
          process.wake.pipe(
            Effect.mapError(
              (cause) =>
                new CodexErrors.CodexAppServerTransportError({
                  operation: "write-output-stream",
                  cause,
                }),
            ),
            Effect.filterOrFail(
              (awake) => awake,
              () => invalidRequest("Codex ended with this thread's VM. Try again."),
            ),
            Effect.andThen(ask),
          ),
        () => {
          asking -= 1;
          return rest.pipe(Effect.delay(AWAKE_AFTER_REQUEST), Effect.forkIn(scope), Effect.asVoid);
        },
      ),
    sleep: Effect.suspend(() => {
      working = false;
      return rest;
    }),
  };
});
type Awake = Effect.Success<ReturnType<typeof keepAwake>>;

type Client = CodexClient.CodexAppServerClient["Service"];

/**
 * An item of ChatGPT's apps, which are off in a guest. The host downloads what one of their sounds
 * links to, so a guest that made one up would have the host make a request for it.
 */
const isAppItem = (payload: unknown) =>
  Predicate.hasProperty(payload, "item") &&
  Predicate.hasProperty(payload.item, "server") &&
  payload.item.server === "codex_apps";

/** What a guest gets in place of the host's, and what the host does beside its requests. */
interface Guest {
  /** Copies in the guest, by the host path that the adapter names. */
  readonly files: Map<string, string>;
  readonly nativeSubagents: boolean;
  /** Before a thread is loaded with the MCP servers its session has now; what it gives, after. */
  readonly loading: Effect.Effect<Effect.Effect<void>>;
  readonly saveHistory: Effect.Effect<void>;
  readonly hasSkills: (names: ReadonlySet<string>) => void;
}
const LOADS_THREAD: ReadonlySet<string> = new Set(["thread/start", "thread/resume", "thread/fork"]);
/** Requests outside a turn that change the thread's history. */
const CHANGES_HISTORY: ReadonlySet<string> = new Set(["thread/revert", "thread/inject_items"]);

/** Undefined for input that a guest can't take: any other kind can name a file on the host. */
const guestInput = (input: unknown, files: ReadonlyMap<string, string>) => {
  if (!Array.isArray(input)) return undefined;
  // An office document's extracted text can have the path of the document in its own.
  const paths = [...files].toSorted(([left], [right]) => right.length - left.length);
  const items = input.flatMap((item: unknown): Array<object> => {
    if (!Predicate.hasProperty(item, "type")) return [];
    if (item.type === "text" && Predicate.hasProperty(item, "text")) {
      const text = paths.reduce(
        (named, [host, guest]) => named.replaceAll(host, () => guest),
        String(item.text),
      );
      return [{ type: "text", text }];
    }
    if (item.type === "image" && Predicate.hasProperty(item, "url")) {
      return String(item.url).startsWith("data:") ? [{ type: "image", url: item.url }] : [];
    }
    if (item.type === "localAudio" && Predicate.hasProperty(item, "path")) {
      const path = files.get(String(item.path));
      return path === undefined ? [] : [{ type: "localAudio", path }];
    }
    return [];
  });
  return items.length === input.length ? items : undefined;
};

/** A client that asks a guest only what it may be asked, and with nothing of the host's in it. */
const guestClient = (client: Client, awake: Awake, guest: Guest): Client => {
  /** The MCP servers of the project's own that its Codex last said it has. */
  let projectServers: ReadonlySet<string> = new Set();
  const rootThreads = new Set<unknown>();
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
      const { config, input, additionalContext, ...picked } = pickKeys(params, allowed);
      const dropped = Object.keys(params).filter((key) => !allowed.has(key));
      if (dropped.length > 0) {
        yield* Effect.logWarning("Left parameters out of a request to Codex in a VM", {
          method,
          dropped,
        });
      }
      const guestItems = allowed.has("input") ? guestInput(input, guest.files) : undefined;
      if (allowed.has("input") && guestItems === undefined) {
        return yield* invalidRequest("Codex can't take this kind of input in a VM thread.");
      }
      guestParams = {
        ...picked,
        ...(Predicate.isObject(config) ? { config: guestConfig(config, projectServers) } : {}),
        ...(guestItems === undefined ? {} : { input: guestItems }),
        ...(Predicate.isObject(additionalContext)
          ? { additionalContext: guestAdditionalContext(additionalContext, guest.nativeSubagents) }
          : {}),
      };
      if (method === "turn/start") rootThreads.add(picked.threadId);
    }
    // Without a config it only looks at a subagent.
    const loaded =
      LOADS_THREAD.has(method) && Predicate.hasProperty(guestParams, "config")
        ? yield* guest.loading
        : Effect.void;
    const answer = yield* awake.during(
      method,
      CHANGES_HISTORY.has(method)
        ? send(guestParams).pipe(Effect.tap(guest.saveHistory))
        : send(guestParams),
    );
    yield* loaded;
    if (method === "skills/list") {
      const { data } = answer as CodexSchema.V2SkillsListResponse;
      guest.hasSkills(enabledSkillNames(data.flatMap(({ skills }) => skills)));
    }
    if (
      method === "config/read" &&
      Predicate.hasProperty(answer, "config") &&
      Predicate.hasProperty(answer.config, "mcp_servers")
    ) {
      projectServers = new Set(Object.keys(answer.config.mcp_servers ?? {}));
    }
    return answer;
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
        : client.handleServerNotification(method, (payload) => {
            if (isAppItem(payload)) return Effect.void;
            // Whoever sees the turn end may delete the VM.
            return method === "turn/completed" &&
              Predicate.hasProperty(payload, "threadId") &&
              rootThreads.has(payload.threadId)
              ? Effect.andThen(guest.saveHistory, handler(payload))
              : handler(payload);
          }),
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
    // One that is ended here may never exit.
    Effect.raceFirst(Deferred.await(broken)),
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
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const runtime = yield* VmRuntime;
  const saveCodexHistory = yield* makeSaveCodexHistory;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  return Effect.fn("CodexVm.open")(
    function* (input: CodexAppServerClientOpenInput) {
      const session = yield* CodexVmSession;
      const login = yield* session.hostLogin;
      const thread = yield* projections.findThread(input.threadId);
      if (thread === null) return yield* new CodexVmThreadMissingError();
      const place = vmThreadPlace(thread);
      const handle = yield* workspace.prepare(place);
      yield* handle.copyIn({
        guestPath: `${GUEST_CODEX_HOME}/auth.json`,
        data: new TextEncoder().encode(guestAuthJson(login)),
      });
      const process = yield* handle.spawnPersistent({
        command: codexVmCommand(login),
        env: { CODEX_HOME: GUEST_CODEX_HOME, ...guestCodexEnvironment(place.threadId, place.vmId) },
        cwd: place.folder,
      });
      const awake = yield* keepAwake(process);
      const saveHistory = saveCodexHistory(place.vmId);
      // Only commands reach a guest, and the proxy asks about each when it is used.
      const userServers = mcpSessions.read(input.threadId).pipe(
        Effect.map((mcpSession) =>
          (mcpSession?.tools?.servers ?? [])
            .flatMap(({ name, transport }) => (transport.type === "stdio" ? [name] : []))
            .toSorted()
            .join(),
        ),
      );
      let loadedServers = yield* userServers;
      let ending = false;
      const files = new Map<string, string>();
      session.started = {
        process,
        login,
        stage: Effect.fn("CodexVm.stage")(
          function* (attachments) {
            if (attachments.length === 0) return;
            const guest = yield* runtime.ensure(place.vmId);
            for (const attachment of attachments) {
              const hostPath = resolveAttachmentPath({ attachmentsDir, attachment });
              if (hostPath === null) continue;
              const extractedHostPath = yield* DocumentText.resolveExtractedTextPath(hostPath).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              );
              const staged = yield* stageVmAttachment({
                handle: guest,
                attachment,
                hostPath,
                extractedHostPath,
              });
              files.set(hostPath, staged.path);
              if (extractedHostPath !== undefined && staged.extracted !== undefined) {
                files.set(extractedHostPath, staged.extracted);
              }
            }
          },
          Effect.mapError((cause) => new CodexVmRefusedError({ reason: "attachments", cause })),
        ),
        hasOtherServers: Effect.map(userServers, (names) => names !== loadedServers),
        end: Effect.suspend(() => {
          ending = true;
          return Effect.ignore(process.kill());
        }),
        hasEnded: Effect.gen(function* () {
          if (ending) {
            yield* Effect.ignore(process.kill("SIGKILL"));
            yield* process.exitCode.pipe(Effect.timeoutOption("2 seconds"));
          }
          return !(yield* awake.during("process", process.stillRuns));
        }).pipe(
          // It ended before it could be asked.
          Effect.catchTags({ CodexAppServerRequestError: () => Effect.succeed(true) }),
          Effect.orElseSucceed(() => false),
        ),
        // Work can go on after the turn ended, such as a subagent's.
        sleep: Effect.andThen(saveHistory, awake.sleep),
      };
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
      return guestClient(Context.get(context, CodexClient.CodexAppServerClient), awake, {
        files,
        nativeSubagents: login !== "openAiSharing",
        loading: Effect.map(userServers, (names) =>
          Effect.sync(() => {
            loadedServers = names;
          }),
        ),
        saveHistory,
        hasSkills: (names) => {
          session.skillNames = names;
        },
      });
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

/** Releasing a session whose app-server ended takes a moment. After this, the message goes on in it. */
const RELEASE_TIMEOUT = "10 seconds";

const adapterInVm = (
  adapter: Adapter,
  credential: ProviderInstance["vmApiCredential"],
): Adapter => {
  const sessions = new Map<ProviderThreadId, CodexVmSessionState>();
  return {
    ...adapter,
    // So that no list of versions applied to the host's Codex decides about the guest's.
    checksVersionAtHandshake: true,
    needsOwnTurn: ({ text, providerThreadId }) => {
      const names = sessions.get(providerThreadId)?.skillNames;
      return Effect.succeed(
        text.matchAll(SKILL_MENTION_PATTERN).some((match) => names?.has(match[2] ?? "") === true),
      );
    },
    getCapabilities: () => Effect.map(adapter.getCapabilities(), capabilitiesInVm),
    openSession: Effect.fn("CodexVm.openSession")(function* (input) {
      const session: CodexVmSessionState = {
        hostLogin: hostLogin(credential),
        started: undefined,
      };
      const released = yield* Deferred.make<void>();
      const runtime = yield* adapter
        .openSession(input)
        .pipe(Effect.provideService(CodexVmSession, session));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const [id, open] of sessions) if (open === session) sessions.delete(id);
        }).pipe(Effect.andThen(Deferred.succeed(released, undefined))),
      );
      const hasEnded = Effect.suspend(() => session.started?.hasEnded ?? Effect.succeed(false));
      const stage = ({ message }: Pick<ProviderAdapter.ProviderAdapterTurnInput, "message">) =>
        Effect.suspend(() => session.started?.stage(message.attachments) ?? Effect.void);
      const prepareTurn = Effect.fnUntraced(function* (
        turn: ProviderAdapter.ProviderAdapterTurnInput,
      ) {
        sessions.set(turn.providerThread.id, session);
        // Codex reads what kind of login it has only at its start.
        const login = yield* session.hostLogin;
        if (session.started !== undefined && session.started.login !== login) {
          yield* session.started.end;
          return yield* new CodexVmRefusedError({ reason: "loginChanged" });
        }
        yield* stage(turn);
        const { providerThread, threadId, modelSelection, runtimePolicy } = turn;
        // Codex takes a thread's MCP servers only as it loads the thread, which ends its commands.
        if (
          session.started !== undefined &&
          (yield* session.started.hasOtherServers) &&
          runtime.unloadThread !== undefined &&
          !(yield* (
            runtime.hasPendingBackgroundWorkForThread?.(providerThread) ?? Effect.succeed(false)
          ))
        ) {
          yield* runtime.unloadThread({ providerThread, awaitClosed: true });
          yield* runtime.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy });
        }
      });
      const { uploadFeedback: _uploadFeedback, ...rest } = runtime;
      return {
        ...rest,
        // Asked before each message gets this session. Upstream releases one whose app-server ended,
        // so the message waits for that and opens a new one, which loads the same Codex thread.
        programReplaced: Effect.gen(function* () {
          if (!(yield* hasEnded)) return false;
          return Option.isSome(
            yield* Deferred.await(released).pipe(Effect.timeoutOption(RELEASE_TIMEOUT)),
          );
        }),
        // Any other failure would have upstream leave the thread's Codex thread for an empty one.
        resumeThread: (thread) =>
          runtime.resumeThread(thread).pipe(
            Effect.catch((cause) =>
              Effect.flatMap(hasEnded, (ended) =>
                Effect.fail(
                  ended
                    ? new ProviderAdapter.ProviderAdapterThreadInUseError({
                        driver: CODEX_DRIVER_KIND,
                        providerThreadId: thread.providerThread.id,
                        detail: new CodexVmRefusedError({ reason: "ended" }).message,
                        cause,
                      })
                    : cause,
                ),
              ),
            ),
          ),
        startTurn: (turn) =>
          prepareTurn(turn).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: CODEX_DRIVER_KIND,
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
          stage(turn).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: CODEX_DRIVER_KIND,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause,
                }),
            ),
            Effect.andThen(runtime.steerTurn(turn)),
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
        sleep: Effect.suspend(() => session.started?.sleep ?? Effect.void),
      };
    }),
  };
};

/** Codex's driver as VM threads need it. Other drivers stay as they are. */
export const withCodexVm = <R>(
  driver: AnyProviderDriver<R>,
): AnyProviderDriver<
  | R
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | CodexInstallation.CodexInstallation
> =>
  driver.driverKind !== CODEX_DRIVER_KIND
    ? driver
    : {
        ...driver,
        create: Effect.fn("CodexVm.createDriver")(function* (input) {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const renewal = yield* Deferred.make<Effect.Effect<void>>();
          const instance = yield* driver.create(input).pipe(
            Effect.provideService(HostLoginRenewal, renewal),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              yield* makeHostCodexSpawner(renewal),
            ),
            Effect.provideService(
              HostProcess.Environment,
              yield* codexHostEnvironment(yield* HostProcess.Environment),
            ),
            // The guest's Codex is the pinned one, which upstream's list of versions is not about.
            Effect.provideService(CodexInstallation.CodexInstallation, {
              ...(yield* CodexInstallation.CodexInstallation),
              compatibility: () => Effect.undefined,
            }),
          );
          // For a sign-in of T3's own, which it renews itself.
          yield* Deferred.succeed(renewal, Effect.void);
          const { snapshot } = instance;
          const loginProblem = yield* codexLoginProblem(input.config, input.environment);
          const inVm = (machine: ServerProvider) =>
            Effect.map(loginProblem, (problem) => codexSnapshotInVm(machine, problem));
          return {
            ...instance,
            snapshot: {
              ...snapshot,
              getSnapshot: Effect.flatMap(snapshot.getSnapshot, inVm),
              refresh: Effect.flatMap(snapshot.refresh, inVm),
              streamChanges: Stream.mapEffect(snapshot.streamChanges, inVm),
            },
            snapshotForCwd: (cwd) =>
              snapshot.getSnapshot.pipe(
                Effect.flatMap(inVm),
                Effect.flatMap((machine) => withProjectSkills(machine, cwd)),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
            orchestrationAdapter: adapterInVm(
              instance.orchestrationAdapter,
              instance.vmApiCredential,
            ),
            vmTextGeneration: yield* makeCodexVmTextGeneration(instance.vmApiCredential),
          };
        }),
      };
