/**
 * Server side of the VM guest proxy: per-thread policy and notices for what it blocks. The proxy
 * is built with the VM runtime, below provider hydration, so the policy (which reads services
 * above it) is bound later by `layerPolicy`, and the MCP route by `layerMcpRoute`; guest requests
 * wait for them.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  threadVmId,
  type VmId,
  type VmNetworkCredential,
  type VmPageBlockedHost,
} from "@t3tools/contracts/vm";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { vmPageBlockedHosts } from "@t3tools/shared/pageNetwork";
import type { VmAccess as ResolvedVmAccess } from "@t3tools/shared/vmAccess";
import { servePreview, type VmPreviewProxy } from "@t3tools/vm-firecracker/preview-proxy";
import * as VmProxy from "@t3tools/vm-firecracker/proxy";
import {
  VmProxyCaMadeAt,
  VmProxyHandler,
  VmRepositorySource,
  VM_GUEST_WORKSPACE,
  VmRuntime,
} from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerConfig from "../config.ts";
import * as VmAccess from "./VmAccess.ts";
import { VmMirrorFetch } from "./VmBranches.ts";
import { VmLoginProcesses, VmLoginRecipes } from "./VmLoginAgents.ts";
import { claimedVmMember } from "./VmMembers.ts";
import { VmCodexScript, VmTunnelScript } from "./vmCodexScript.ts";
import { loadVmReplay, VM_REPLAY_INSTANCE_ID } from "./vmReplay.ts";
import * as VmUserMcp from "./VmUserMcp.ts";

type PolicyFor = (threadId: ThreadId) => Effect.Effect<VmProxy.VmNetworkPolicy>;
type ReplayFor = NonNullable<VmProxy.VmProxyOptions["replay"]>;
type ThreadFor = VmProxy.VmProxyOptions["thread"];

// A guest spraying host names must not flood its run with notices.
const MAX_NOTICES_PER_RUN = 50;

const DENY_ALL: VmProxy.VmNetworkPolicy = {
  allowlist: [],
  downloadHosts: [],
  credentials: [],
  providerCredential: () => Effect.undefined,
  git: undefined,
  mcp: () => Effect.undefined,
};

export class VmNetworkProxy extends Context.Service<
  VmNetworkProxy,
  {
    readonly handle: VmProxy.VmProxy["handle"];
    readonly caMadeAt: number;
    readonly blocked: VmProxy.VmProxy["blocked"];
    readonly repository: VmProxy.VmProxy["repository"];
    readonly recheck: VmProxy.VmProxy["recheck"];
    readonly refreshBranches: VmProxy.VmProxy["refreshBranches"];
    /**
     * A proxy to what the thread's pages may reach, as it is for each connection, for one page the
     * host draws for it; None when the thread may reach nothing.
     */
    readonly servePage: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<VmProxy.VmPageProxy>, VmProxy.VmPageProxyError, Scope.Scope>;
    /** The network of the browser that draws the VM's servers: the VM's own ports and its allowlist. */
    readonly servePreview: (
      vmId: VmId,
    ) => Effect.Effect<VmPreviewProxy, VmProxy.VmPageProxyError, Scope.Scope>;
    /** What that browser's pages are refused now because of download-only hosts. */
    readonly previewBlocked: (vmId: VmId) => Stream.Stream<ReadonlyArray<VmPageBlockedHost>>;
    readonly bindPolicy: (bound: {
      readonly policyFor: PolicyFor;
      readonly replayFor: ReplayFor;
      readonly threadFor: ThreadFor;
    }) => Effect.Effect<void>;
    readonly bindMcp: (serve: VmProxy.VmMcpServe) => Effect.Effect<void>;
  }
>()("t3/vm/VmNetworkProxy") {}

export const layer = Layer.effect(
  VmNetworkProxy,
  Effect.gen(function* () {
    const bound = yield* Deferred.make<{
      readonly policyFor: PolicyFor;
      readonly replayFor: ReplayFor;
      readonly threadFor: ThreadFor;
    }>();
    const mcpRoute = yield* Deferred.make<VmProxy.VmMcpServe>();
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const codexScript = yield* VmCodexScript;
    const dial = yield* VmTunnelScript;
    const loginRecipes = yield* VmLoginRecipes;
    const loginProcesses = yield* VmLoginProcesses;
    const ca = yield* VmProxy.loadOrCreateCa(path.join(baseDir, "vm", "proxy-ca.pem"));
    const policy: PolicyFor = (threadId) =>
      Deferred.await(bound).pipe(Effect.flatMap(({ policyFor }) => policyFor(threadId)));
    const proxy = yield* VmProxy.make({
      thread: (vmId, claim) =>
        Deferred.await(bound).pipe(Effect.flatMap(({ threadFor }) => threadFor(vmId, claim))),
      policy,
      login: (instanceId) => {
        const recipe = loginRecipes.get(instanceId);
        return recipe === undefined
          ? undefined
          : { hosts: recipe.hosts, process: loginProcesses.find(instanceId) };
      },
      replay: (threadId) =>
        Deferred.await(bound).pipe(Effect.flatMap(({ replayFor }) => replayFor(threadId))),
      serveMcp: (input) =>
        Deferred.await(mcpRoute).pipe(Effect.flatMap((serveMcp) => serveMcp(input))),
      ca,
      ...(codexScript === undefined ? {} : { codexOrigin: codexScript.origin }),
      ...(dial === undefined ? {} : { dial }),
    });
    /** Each open preview, with the hosts its pages were refused for being download only. */
    const previews = new Map<
      VmPreviewProxy,
      { readonly vmId: VmId; readonly asked: Set<string> }
    >();
    // Each value says only that something about them, or about access, may have changed.
    const previewChanges = yield* SubscriptionRef.make(0);
    const previewsChanged = SubscriptionRef.update(previewChanges, (count) => count + 1);
    const vmPolicy = (vmId: VmId) =>
      Deferred.await(bound).pipe(
        Effect.flatMap(({ threadFor }) => threadFor(vmId, undefined)),
        Effect.flatMap((threadId) =>
          threadId === undefined ? Effect.succeed(DENY_ALL) : policy(threadId),
        ),
      );
    return {
      ...proxy,
      caMadeAt: ca.madeAt,
      recheck: Effect.suspend(() =>
        Effect.forEach([proxy, ...previews.keys()], ({ recheck }) => recheck, { discard: true }),
      ).pipe(Effect.andThen(previewsChanged)),
      servePreview: Effect.fn("VmNetworkProxy.servePreview")(function* (vmId: VmId) {
        const asked = new Set<string>();
        const preview = yield* servePreview({
          vmId,
          hosts: vmPolicy(vmId),
          onDownloadOnly: Effect.fnUntraced(function* (hostname) {
            // Per connection a page opens, so no span and no news of a host already known.
            if (asked.has(hostname) || asked.size >= VmProxy.MAX_ASKED_PAGE_HOSTS) return;
            asked.add(hostname);
            yield* previewsChanged;
          }),
        });
        yield* Effect.acquireRelease(
          Effect.sync(() => previews.set(preview, { vmId, asked })),
          () =>
            Effect.suspend(() => {
              previews.delete(preview);
              return previewsChanged;
            }),
        );
        return preview;
      }),
      previewBlocked: (vmId) =>
        SubscriptionRef.changes(previewChanges).pipe(
          Stream.mapEffect(() => {
            const asked = [...previews.values()].flatMap((preview) =>
              preview.vmId === vmId ? [...preview.asked] : [],
            );
            return asked.length === 0
              ? Effect.succeed([])
              : Effect.map(vmPolicy(vmId), (hosts) => vmPageBlockedHosts(hosts, asked));
          }),
          Stream.changesWith((a, b) => Equal.equals(a, b)),
        ),
      servePage: Effect.fn("VmNetworkProxy.servePage")(function* (threadId: ThreadId) {
        const hosts = policy(threadId);
        const { allowlist, downloadHosts } = yield* hosts;
        return allowlist.length + downloadHosts.length === 0
          ? Option.none()
          : Option.some(yield* VmProxy.servePage({ hosts }));
      }),
      bindPolicy: Effect.fn("VmNetworkProxy.bindPolicy")(function* (policies) {
        yield* Deferred.succeed(bound, policies);
      }),
      bindMcp: Effect.fn("VmNetworkProxy.bindMcp")(function* (serve: VmProxy.VmMcpServe) {
        yield* Deferred.succeed(mcpRoute, serve);
      }),
    };
  }),
);

/** Gives guest connections to the proxy; provide it to the VM runtime layer. */
export const layerHandler = Layer.effectContext(
  Effect.gen(function* () {
    const proxy = yield* VmNetworkProxy;
    return Context.make(VmProxyHandler, proxy.handle).pipe(
      Context.add(VmProxyCaMadeAt, proxy.caMadeAt),
    );
  }),
);

/** New data disks are layered over what the git route serves their thread. */
export const layerRepositorySource = Layer.effect(
  VmRepositorySource,
  Effect.gen(function* () {
    return (yield* VmNetworkProxy).repository;
  }),
);

/** Lets the branch list fetch a project's mirror as its VMs do, without fetching twice. */
export const layerMirrorFetch = Layer.effect(
  VmMirrorFetch,
  Effect.gen(function* () {
    return (yield* VmNetworkProxy).refreshBranches;
  }),
);

/** The header a credential becomes; one without a value (a secret that went missing) sends nothing. */
const credentialHeader = (
  credential: VmNetworkCredential,
): VmProxy.VmHostCredential["header"] | undefined => {
  if (credential.value === "") return undefined;
  switch (credential.scheme) {
    case "basic": {
      const pair = `${credential.name ?? ""}:${credential.value}`;
      return { name: "authorization", value: `Basic ${Buffer.from(pair).toString("base64")}` };
    }
    case "bearer":
      return { name: "authorization", value: `Bearer ${credential.value}` };
    case "header":
      return credential.name === undefined
        ? undefined
        : { name: credential.name, value: credential.value };
  }
};

/** One without a header keeps its place, so no wider entry stands in for it. */
const hostCredentials = (
  credentials: ResolvedVmAccess["credentials"],
): ReadonlyArray<VmProxy.VmHostCredential> =>
  credentials.map(({ entry, credential, vmOnly }) => {
    const header = credential === null ? undefined : credentialHeader(credential);
    return {
      host: entry,
      ...(header === undefined ? {} : { header }),
      ...(vmOnly === true ? { vmOnly } : {}),
    };
  });

/**
 * A thread reaches the hosts its VM's access allows and its own project's repository, with its own
 * provider instance's credential, its own T3 MCP session, and its own processes of the user's MCP
 * servers opted into VM threads. Its project's VM setup comes with it, from the server's settings
 * only.
 */
export const makeVmNetworkPolicy = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const vmAccess = yield* VmAccess.VmAccess;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
  const userMcp = yield* Effect.serviceOption(VmUserMcp.VmUserMcp);
  const runtime = yield* VmRuntime;
  const guestHasCommit = Effect.fn("VmNetworkProxy.guestHasCommit")(
    function* (vmId: VmId, commit: string) {
      const vm = yield* runtime.ensure(vmId, { needs: "memory" });
      const found = yield* vm.exec({
        command: ["git", "cat-file", "-e", `${commit}^{commit}`],
        cwd: VM_GUEST_WORKSPACE,
      });
      return found.exitCode === 0;
    },
    Effect.timeout("10 seconds"),
    // Without an answer a push may still add to a branch.
    Effect.orElseSucceed(() => false),
  );
  // The thread's current credential, and only one issued for it as a VM thread: any other
  // would open every tool to the guest.
  const mcpSession = Effect.fn("VmNetworkProxy.mcpSession")(function* (threadId: ThreadId) {
    const session = yield* mcpSessions.read(threadId);
    if (session === undefined) return undefined;
    const scope = yield* mcpRegistry.resolve(
      session.authorizationHeader.replace(/^Bearer\s+/u, ""),
    );
    return scope?.thread.threadId === threadId && scope.thread.vm === true
      ? { authorization: session.authorizationHeader }
      : undefined;
  });
  return Effect.fn("VmNetworkProxy.policy")(
    function* (threadId: ThreadId) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null) return DENY_ALL;
      const resolved = yield* vmAccess.forThread(threadId);
      if (resolved === undefined) return DENY_ALL;
      const { access, settings } = resolved;
      const project = yield* projects.get(thread.projectId);
      return {
        allowlist: access.allowlist,
        downloadHosts: access.downloadHosts,
        credentials: hostCredentials(access.credentials),
        providerCredential: (asked) =>
          registry
            .getInstance(thread.providerInstanceId)
            .pipe(
              Effect.flatMap((instance) => instance?.vmApiCredential?.(asked) ?? Effect.undefined),
            ),
        git: Option.match(project, {
          onNone: () => undefined,
          onSome: ({ workspaceRoot }) => ({
            workspaceRoot,
            branch: thread.branch,
            guestHasCommit: (commit: string) => guestHasCommit(threadVmId(thread), commit),
          }),
        }),
        mcp: () => mcpSession(threadId),
        userMcp: (name) =>
          Option.isNone(userMcp) ? Effect.undefined : userMcp.value.handler(threadId, name),
        setup: {
          projectId: thread.projectId,
          settings: settings.vmSetup,
          ownAccess: [...access.view.network, ...access.view.credentials].some(
            ({ source }) => source === "thread",
          ),
        },
      };
    },
    Effect.orElseSucceed(() => DENY_ALL),
  );
});

/**
 * Which threads a dev server answers from recordings: those the server itself has on the replay
 * instance. A thread that can't be read is `unknown`, so it is refused rather than sent on.
 */
export const makeReplayFor = Effect.fn("VmNetworkProxy.makeReplayFor")(function* (
  answer: VmProxy.VmProviderReplay | undefined,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const replayFor: ReplayFor = (threadId) =>
    answer === undefined
      ? Effect.undefined
      : projections.findThread(threadId).pipe(
          Effect.map((thread) =>
            thread?.providerInstanceId === VM_REPLAY_INSTANCE_ID ? answer : undefined,
          ),
          Effect.orElseSucceed(() => "unknown" as const),
        );
  return replayFor;
});

const blockedMessage = ({ hostname, method, reason, git }: VmProxy.VmBlockedRequest) =>
  reason === undefined
    ? `The VM network policy blocked a request to ${hostname}.`
    : git
      ? `${hostname} is download only in this VM thread, so Git was refused.`
      : `${hostname} is download only in this VM thread, so a ${method} request was refused.`;

/**
 * One upserted `system_notice` per (run, hostname, reason). A denial outside a run (a person at the VM
 * terminal) writes nothing: the 403 they see names the host, and there is no turn to attach to.
 */
export const reportBlockedRequests = Effect.fn("VmNetworkProxy.reportBlockedRequests")(function* (
  blocked: Stream.Stream<VmProxy.VmBlockedRequest>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const noticed = new Map<ThreadId, { readonly runId: RunId; readonly signals: Set<string> }>();

  const report = Effect.fn("VmNetworkProxy.reportBlockedRequest")(
    function* (request: VmProxy.VmBlockedRequest) {
      const { threadId, hostname, method, reason, git } = request;
      const signal = reason === undefined ? hostname : `${reason}:${hostname}`;
      // Read again at commit time.
      const activeRun = Effect.suspend(() => projections.getThreadShell(threadId)).pipe(
        Effect.map((shell) => shell?.activeRunId ?? null),
      );
      const runId = yield* activeRun;
      if (runId === null) {
        noticed.delete(threadId);
        return;
      }
      let seen = noticed.get(threadId);
      if (seen?.runId !== runId) {
        seen = { runId, signals: new Set() };
        noticed.set(threadId, seen);
      }
      if (seen.signals.has(signal) || seen.signals.size >= MAX_NOTICES_PER_RUN) return;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        // A run that finished meanwhile must not gain a notice after its end.
        onlyIf: activeRun.pipe(
          Effect.map((current) => current === runId),
          Effect.orElseSucceed(() => false),
        ),
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: `network-blocked:${signal}` }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position, after the run's existing items.
              ordinal: 0,
              status: "completed",
              title: "Network request blocked",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "warning",
              message: blockedMessage(request),
              networkBlocked: {
                hostname,
                method,
                ...(reason === undefined ? {} : { reason }),
                ...(git === undefined ? {} : { git }),
              },
            },
          },
        ],
      });
      seen.signals.add(signal);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record a blocked VM network request", { cause }),
    ),
  );

  yield* blocked.pipe(Stream.runForEach(report));
});

/** Binds the policy, applies its changes to open connections and reports denials; build it where the projection and registry exist. */
export const layerPolicy = Layer.effectDiscard(
  Effect.gen(function* () {
    const proxy = yield* VmNetworkProxy;
    const replay = yield* loadVmReplay;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* proxy.bindPolicy({
      policyFor: yield* makeVmNetworkPolicy,
      replayFor: yield* makeReplayFor(replay === undefined ? undefined : yield* replay.makeAnswer),
      // One that can't be read is none of the VM's, so its request is refused.
      threadFor: (vmId, claim) =>
        claimedVmMember(vmId, claim).pipe(
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
          Effect.orElseSucceed(() => undefined),
        ),
    });
    const vmAccess = yield* VmAccess.VmAccess;
    yield* vmAccess.changes.pipe(
      Stream.runForEach(() => proxy.recheck),
      Effect.forkScoped,
    );
    yield* forkParked(reportBlockedRequests(proxy.blocked));
  }),
);

/**
 * Effect waits, uninterruptibly, until the client took a whole body of 1 MiB or more. A guest that
 * doesn't read would then hold the server's shutdown, and no VM be saved; a stream is interrupted.
 */
const streamedAnswer = (response: HttpServerResponse.HttpServerResponse) =>
  response.body._tag === "Uint8Array"
    ? HttpServerResponse.setBody(
        response,
        HttpBody.stream(
          Stream.succeed(response.body.body),
          response.body.contentType,
          response.body.contentLength,
        ),
      )
    : response;

/**
 * Answers guests' MCP requests with the router's own `/mcp` route, in this process, so the token
 * the proxy adds is checked as any caller's. Build it above that route: requests wait until then.
 */
export const layerMcpRoute = Layer.effectDiscard(
  Effect.gen(function* () {
    const proxy = yield* VmNetworkProxy;
    const router = yield* HttpRouter.HttpRouter;
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The router's own type; makeHandler turns every failure into a response.
    const app = router.asHttpEffect();
    const { host } = new URL(VmProxy.VM_MCP_URL);
    yield* proxy.bindMcp(
      Effect.fn("VmNetworkProxy.serveMcp")(function* ({ request, response, headers, body }) {
        const method = request.method ?? "";
        // A constant URL: nothing the guest sent picks the route.
        const routed = HttpServerRequest.fromWeb(
          new Request(VmProxy.VM_MCP_URL, {
            method,
            headers: [
              ...Object.entries(headers).map(([name, value]): [string, string] => [
                name,
                String(value),
              ]),
              ["host", host],
            ],
            ...(method === "GET" ? {} : { body }),
          }),
        );
        // The original request only carries the connection: a guest that leaves interrupts the call.
        const answer = yield* NodeHttpServer.makeHandler(
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- As above.
          app.pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, routed),
            Effect.map(streamedAnswer),
          ),
          { scope },
        ).pipe(Effect.provideContext(context));
        // A write that races the guest's disconnect must not be an uncaught error.
        response.on("error", () => {});
        // It left while the request waited: no close event is still to come.
        if (response.destroyed) return;
        answer(request, response);
      }),
    );
  }),
);
