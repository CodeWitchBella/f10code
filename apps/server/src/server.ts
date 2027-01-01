import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as AgentPullRequestEnds from "./orchestration-v2/AgentPullRequestEnds.ts";
import * as PullRequestWatchReactor from "./orchestration-v2/PullRequestWatchReactor.ts";
import * as DelegatedTaskQuestionReactor from "./orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
// Effect wraps this raw Node HTTP server after its startup and write-error guards attach.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as KeepAwake from "./background/KeepAwake.ts";
import * as HostTimeZone from "./scheduling/HostTimeZone.ts";
import * as ServerConfig from "./config.ts";
import * as GatewayLink from "./gateway/GatewayLink.ts";
import * as GatewayServe from "./gateway/GatewayServe.ts";
import * as HostCliSocket from "./gateway/hostCliSocket.ts";
import { withRootRequestSpans, withUntracedRequests } from "./http.ts";
import * as ServerHttp from "./http.ts";
import {
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import { claimLoopback, needsLoopbackClaim } from "./loopbackClaim.ts";
import * as Ws from "./ws.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as NodePtyAdapter from "./terminal/NodePtyAdapter.ts";
import * as PullRequestHttp from "./pullRequest/http.ts";
import * as PreviewHttp from "./preview/http.ts";
import * as ThreadBrowser from "./preview/ThreadBrowser.ts";
import * as SpeechCleanupTagger from "./speech/cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./speech/SpeechModelStore.ts";
import * as LocalSpeechSynthesis from "./speech/LocalSpeechSynthesis.ts";
import * as MathSpeech from "./speech/MathSpeech.ts";
import * as SpeechAligner from "./speech/SpeechAligner.ts";
import * as SpeechService from "./speech/SpeechService.ts";
import * as CloudSpeech from "./speech/CloudSpeech.ts";
import { speechHttpApiLayer } from "./speech/http.ts";
import * as OpenRouterSignIn from "./speech/OpenRouterSignIn.ts";
import { speechStreamRouteLayer } from "./speech/stream.ts";
import * as SpeechSynthesisStreams from "./speech/synthesisStreams.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as IssueTrackerBindings from "./persistence/IssueTrackerBindings.ts";
import * as IssueTrackerRegistry from "./issue/IssueTrackerRegistry.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "./persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as DelegatedTaskAnalytics from "./telemetry/DelegatedTaskAnalytics.ts";
import * as ProviderUsageAnalytics from "./telemetry/ProviderUsageAnalytics.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "./provider/resetCreditCoordinator.ts";
import * as EventNdjsonLogger from "./provider/EventNdjsonLogger.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderHostLive from "./provider/ProviderHostLive.ts";
import * as ProviderAutoUpdate from "./provider/ProviderAutoUpdate.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import { sourceControlDefinitions } from "./sourceControl/sourceControlDefinitions.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as AppSsh from "./appSsh.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import * as ProviderInstanceRegistryHydration from "./provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderHostPathWatcher from "./provider/ProviderHostPathWatcher.ts";
import * as ProjectSettingsOverrideSweep from "./provider/ProjectSettingsOverrideSweep.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as PeerForwarding from "./peer/PeerForwarding.ts";
import * as RemoteDelegation from "./peer/RemoteDelegation.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerClientPairingHttp from "./peer/http.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as HandoffGit from "./peer/handoff/HandoffGit.ts";
import * as HandoffImport from "./peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerMcpClient from "./peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as McpClientOAuth from "./mcp/McpClientOAuth.ts";
import * as CommandRelay from "./mcp/CommandRelay.ts";
import * as McpGateway from "./mcp/McpGateway.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpServerIcons from "./mcp/McpServerIcons.ts";
import * as McpSignInNotices from "./mcp/McpSignInNotices.ts";
import * as McpGatewayHttp from "./mcp/McpGatewayHttp.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DeviceHubProxy from "./device/DeviceHubProxy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as ServerBrowserStream from "./preview/ServerBrowserStream.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as VmBrowsers from "./preview/VmBrowsers.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as HomeWidgets from "./homeWidgets.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as NativeAppIconResolver from "./assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as VendorCliInstallation from "./provider/VendorCliInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as FirecrackerVmRuntime from "@t3tools/vm-firecracker/firecracker";
import * as VmHost from "@t3tools/vm-firecracker/host";
import { VmRuntimeConfig } from "@t3tools/vm-firecracker/runtime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as VmBranches from "./vm/VmBranches.ts";
import * as VmAccess from "./vm/VmAccess.ts";
import * as VmTaskAccess from "./vm/VmTaskAccess.ts";
import * as VmClaude from "./vm/VmClaude.ts";
import * as VmImageUpdater from "./vm/VmImageUpdater.ts";
import * as VmNetworkProxy from "./vm/VmNetworkProxy.ts";
import * as VmStartNotices from "./vm/VmStartNotices.ts";
import * as VmUserMcp from "./vm/VmUserMcp.ts";
import { launcherAptSuite } from "./vm/agentsUnavailable.ts";
import * as VmAvailabilityTracker from "./vm/VmAvailabilityTracker.ts";
import * as VmCheckpointStore from "./vm/VmCheckpointStore.ts";
import * as VmThreadWorkspace from "./vm/VmThreadWorkspace.ts";
import * as VmWorkspaceFiles from "./vm/VmWorkspaceFiles.ts";
import * as VmCredentials from "./vm/VmCredentials.ts";
import * as VmDelegation from "./vm/VmDelegation.ts";
import * as VmTaskFiles from "./vm/VmTaskFiles.ts";
import * as VmForge from "./vm/VmForge.ts";
import * as VmThreads from "./vm/VmThreads.ts";
import * as VmGivenCredentials from "./vm/VmGivenCredentials.ts";
import * as VmEditorAccess from "./vm/VmEditorAccess.ts";
import * as VmServers from "./vm/VmServers.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderUsageLimitsIngestion from "./provider/ProviderUsageLimitsIngestion.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "./vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as Observability from "./observability/Observability.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as HealthTelemetry from "./telemetry/HealthTelemetry.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ReplayMarkers from "./auth/replayMarkers.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as CodexManagedTokenBroker from "./provider/CodexManagedTokenBroker.ts";
import { MAX_PATH_SEGMENT } from "./scheduledTasks/webhookPath.ts";
import * as WebhookRoute from "./scheduledTasks/webhookRoute.ts";
import * as McpOAuth from "./auth/McpOAuth.ts";
import * as McpOAuthHttp from "./auth/mcpOAuthHttp.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as GuestHttp from "./guest/http.ts";
import * as LinkThreadHttp from "./peer/linkThreadHttp.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as DesktopAppUpdate from "./desktopUpdate/DesktopAppUpdate.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as HistoryReads from "./diagnostics/HistoryReads.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./resourceTelemetry/ResourceMonitorBinary.ts";
import * as ProcessGroupMetrics from "./resourceTelemetry/ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as AntigravityUsage from "./provider/Drivers/AntigravityUsage.ts";
import * as MuseUsageHome from "@t3tools/provider-muse/server/MuseUsageHome";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as UsageService from "./usage/UsageService.ts";
import * as WrappedService from "./wrapped/WrappedService.ts";
import * as CodexUsageHistory from "./usage/CodexUsageHistory.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as WorkflowForge from "./workflows/WorkflowForge.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as IdleCompactionService from "./orchestration-v2/IdleCompactionService.ts";
import { OrchestratorV2 } from "./orchestration-v2/Orchestrator.ts";
import * as BackgroundCompactionService from "./orchestration-v2/BackgroundCompactionService.ts";
import * as ThreadPullRequestService from "./orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ProjectionMaintenance from "./orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import { closeNonPrivateNetworkConnections, loopbackUrlHostForAddress } from "./startupAccess.ts";
import * as OrchestrationHttp from "./orchestration-v2/http.ts";
import * as ProjectHttp from "./project/http.ts";
import * as NetService from "@t3tools/shared/Net";
import { manageTailscaleServe } from "@t3tools/tailscale";
import * as ServerActivation from "./serverActivation.ts";
import { ShutdownSaveListeners } from "./shutdownSave.ts";

// Escaped MCP handoff provenance and webhook hook ids can exceed find-my-way's 100-character
// segment default.
const HTTP_ROUTER_CONFIG = {
  maxParamLength: MAX_PATH_SEGMENT,
} as const;

// Skip Effect's default 20 s grace; WebSocket scope finalizers already close connections gracefully.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerResourceAttribution = ResourceAttribution.layer;
const layerApplicationObservability = Observability.layer.pipe(
  Layer.provideMerge(layerResourceAttribution),
);

// Share rotation state so driver loggers cannot race.
const layerProviderEventLoggers = Layer.effect(
  ProviderEventLoggers.ProviderEventLoggers,
  Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig.ServerConfig;
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const store = yield* EventNdjsonLogger.makeEventNdjsonLogStore(providerEventLogPath, {
      attribution,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(error.message, { error }).pipe(
          Effect.annotateLogs({ scope: "provider-observability" }),
          Effect.as(undefined),
        ),
      ),
    );
    if (!store) return ProviderEventLoggers.NoOpProviderEventLoggers;
    yield* Effect.addFinalizer(() => store.close());
    return { native: store.logger("native"), canonical: store.logger("canonical") };
  }),
);

const layerPtyAdapter = NodePtyAdapter.layer;

const layerServerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(ManagedPolicy.layer),
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

const layerVmRuntime = Layer.mergeAll(
  VmThreadWorkspace.layer,
  VmAvailabilityTracker.layer,
  // Out to every `VmBranches`: it is a reference, so without it they would quietly not fetch.
  VmNetworkProxy.layerMirrorFetch,
).pipe(
  Layer.provideMerge(FirecrackerVmRuntime.layer.pipe(Layer.provide(VmHost.layer))),
  Layer.provide(
    Layer.mergeAll(
      VmNetworkProxy.layerHandler,
      VmNetworkProxy.layerRepositorySource,
      VmClaude.layerSource,
      VmClaude.layerUserConfigSource,
      VmImageUpdater.layerGate,
    ),
  ),
  // Out to the reactors too: they bind the proxy's policy, report what it blocks, and bind
  // which Claude each VM runs.
  Layer.provideMerge(Layer.mergeAll(VmNetworkProxy.layer, VmClaude.layer, VmImageUpdater.layer)),
  Layer.provide(
    Layer.effect(
      VmRuntimeConfig,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const settings = yield* ServerSettings.ServerSettingsService;
        const saveListeners = yield* ShutdownSaveListeners;
        // For vm:prove's throwaway server: below the setting's one-minute floor.
        const idleSeconds = yield* Config.Number("T3CODE_VM_IDLE_TIMEOUT_SECONDS").pipe(
          Config.option,
          Effect.orDie,
        );
        return {
          baseDir: config.baseDir,
          stateDir: config.stateDir,
          onShutdownSave: () => {
            for (const tell of saveListeners) tell();
          },
          aptSuite: yield* launcherAptSuite(config.baseDir),
          hasProviderInstance: settings.hasProviderInstance,
          settings: settings.getSettings.pipe(
            Effect.map((current) =>
              Option.match(idleSeconds, {
                onNone: () => current.vm,
                onSome: (seconds) => ({ ...current.vm, idleTimeoutMinutes: seconds / 60 }),
              }),
            ),
            Effect.orDie,
          ),
        };
      }),
    ),
  ),
  Layer.provide(layerServerSettings),
);

const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(layerServerSettings),
);

// The launcher reads the receiver optionally, so the dependency has to be provided by hand.
const layerExternalLauncher = ExternalLauncher.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerResourceTelemetry = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(layerNativeTelemetry),
  Layer.provideMerge(layerDesktopTelemetryReceiver),
);

const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

// A fresh receiver layer would open a second reader on the desktop telemetry fd.
const layerDesktopAppUpdate = DesktopAppUpdate.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerBackground = BackgroundPolicy.layer.pipe(
  Layer.provide(layerHostPowerMonitor),
  Layer.provideMerge(layerServerSettings),
);

const layerUsage = UsageService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AntigravityUsage.layer,
      MuseUsageHome.layer,
      CodexUsageHistory.layer,
      CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    ).pipe(Layer.provide(ProviderHostLive.layer.pipe(Layer.provide(ServerSecretStore.layer)))),
  ),
  Layer.provide(layerServerSettings),
);

const layerResourceDiagnostics = Layer.mergeAll(
  HostResources.layer.pipe(Layer.provide(layerNativeTelemetry)),
  layerResourceTelemetry,
  ProcessDiagnostics.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessGroupMetrics.layer.pipe(Layer.provide(layerResourceTelemetry)),
);

// NodeServices and NodeHttpServer each output Node's own spawner and file system, so each is
// followed by these.
const layerFileSystem = AsarSafeFileSystem.layer.pipe(Layer.provide(NodeServices.layer));

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    const { host, port } = config;
    // Before binding: a host the policy does not allow must never listen, not even briefly.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
      authPolicy: EnvironmentAuthPolicy.resolveServerAuthPolicy(config),
      host,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      privateNetworkOnly: config.privateNetworkOnly,
    });
    // Under a gateway Serve is off (cli/config.ts), and a packaged server has no port.
    if (config.gatewayFd === undefined) {
      yield* ManagedLimits.closeTailscaleServeTo(policy, { host: bindHost, port: config.port });
    }
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    let httpServer: NodeHttp.Server | undefined;
    const createNodeServer = () => {
      const server = rejectRequestsUntilServing(
        exemptLongUploadsFromRequestTimeout(
          keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
        ),
        () => Ref.getUnsafe(migrationProgress.current),
      );
      if (config.privateNetworkOnly) {
        runSync(closeNonPrivateNetworkConnections(server));
      }
      httpServer = server;
      return server;
    };
    const serverOptions = {
      gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
      // Context takeover stays enabled (ws default) so the compression
      // window is shared across frames — that also makes small frames cheap
      // to compress, so no size threshold is set (ws only honors
      // `threshold` when context takeover is disabled).
      websocket: { perMessageDeflate: true },
    };
    const socketPath = config.hostCliSocketPath;
    const layerServices = Layer.merge(SpawnWorker.layerServer, layerFileSystem);
    if (ServerConfig.listensOnSocketOnly(config)) {
      return HostCliSocket.layerHttpServer(createNodeServer, serverOptions, socketPath).pipe(
        Layer.merge(layerServices),
      );
    }
    const layerListen = NodeHttpServer.layer(createNodeServer, {
      host: bindHost,
      port,
      ...serverOptions,
    });
    const layerServe = needsLoopbackClaim(yield* HostProcess.Platform, bindHost)
      ? Layer.effectDiscard(Effect.suspend(() => claimLoopback(httpServer!))).pipe(
          Layer.provideMerge(layerListen),
        )
      : layerListen;
    const layerHostCliSocket = Layer.effect(
      HostCliSocket.HostCliSocketPath,
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        if (socketPath === undefined || httpServer === undefined) return { path: undefined };
        return yield* HostCliSocket.listen(httpServer, socketPath).pipe(
          Effect.as({ path: socketPath }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Commands on this host cannot reach the server", {
              socketPath,
              cause,
            }).pipe(Effect.as({ path: undefined })),
          ),
        );
      }),
    );
    return layerHostCliSocket.pipe(Layer.provideMerge(layerServe), Layer.merge(layerServices));
  }),
).pipe(
  Layer.provide(ManagedPolicy.layer),
  // NodeHttpServer.layer also outputs NodeServices, whose spawner would shadow the wrapped one.
  (layer) => ProcessLauncher.layerServer.pipe(Layer.provideMerge(layer)),
);

const layerPlatformServices = DocumentText.layer.pipe(
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SpawnWorker.layerServer, layerFileSystem),
  ),
);

const layerPersistence = Layer.empty.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));

const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer));

const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(SourceControlBuiltInDrivers.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerRepositoryIdentityResolver = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    return yield* RepositoryIdentityResolver.make({
      refine: Effect.fn(function* (identity: RepositoryIdentity) {
        const claimed = identity.provider !== undefined && identity.provider !== "unknown";
        for (const { kind } of sourceControlDefinitions.definitions) {
          // A host refines only identities it claimed or no host did, so others stay unloaded.
          if (claimed && kind !== identity.provider) continue;
          const provider = yield* registry.get(kind);
          if (provider.refineRepositoryIdentity === undefined) continue;
          const refined = yield* provider.refineRepositoryIdentity({
            identity,
            resolveContext: (input) =>
              registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
          });
          if (refined !== identity) return refined;
        }
        return identity;
      }),
    });
  }),
).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(ProcessRunner.layer));

const layerPullRequestService = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(layerSourceControlProviderRegistry),
  Layer.provide(SourceControlRateLimit.layer),
);

// Both read the one registry, so a standalone tracker connected in Settings is the same
// instance the listing reads through.
const layerIssueService = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
  Layer.provide(Layer.merge(IssueTrackerRegistry.layer, IssueTrackerBindings.layer)),
);

// One instance serves MCP link calls and refreshes snapshots on thread events.
const layerThreadIssueService = ThreadIssueService.layer;

const layerGitManager = GitManager.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
  Layer.provideMerge(RuntimeLayer.layerProjectSetupScriptRunner),
  Layer.provideMerge(WorktreeSetupTracker.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(TextGeneration.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
);

const layerGit = Layer.empty.pipe(
  Layer.provideMerge(layerGitManager),
  Layer.provideMerge(GitVcsDriver.layer),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provide(VmBranches.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(layerGit),
);

const layerSourceControlRepositoryService = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
);

const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(
  Layer.provide(layerSourceControlRepositoryService),
);

const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(GitVcsDriver.layer),
);

const layerReview = ReviewService.layer.pipe(
  Layer.provideMerge(layerKnownWorkspaces),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerVcs = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
  Layer.provideMerge(layerGitWorkflow),
  Layer.provideMerge(layerReview),
  Layer.provideMerge(layerSourceControlRepositoryService),
  Layer.provideMerge(
    SourceControlSignIn.layer.pipe(Layer.provide(layerSourceControlProviderRegistry)),
  ),
  Layer.provideMerge(layerProjectCloneTracker),
  Layer.provideMerge(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(layerGitWorkflow),
      // The orchestration runtime also consumes the broadcaster (run
      // finalization), so the policy cannot read the store from the runtime's
      // output.
      Layer.provide(
        VcsStatusBroadcaster.layerAutoPullPolicy.pipe(Layer.provide(ProjectStore.layer)),
      ),
    ),
  ),
);

// VM threads' checkpoints route to their guests; every other folder's stay on the host.
const layerCheckpointStore = VmCheckpointStore.layer.pipe(
  Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
  Layer.provide(ProjectionStoreV2.layer),
);

const layerPortScanner = PortScanner.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerBackground),
);

const layerTerminal = TerminalManager.layer(
  ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap,
).pipe(
  Layer.provide(layerPtyAdapter),
  Layer.provide(layerPortScanner),
  Layer.provide(layerNativeTelemetry),
);

const layerPreview = Layer.empty.pipe(
  Layer.provideMerge(PreviewTunnel.layer),
  Layer.provideMerge(PreviewManager.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
  Layer.provideMerge(layerPortScanner),
);

const layerDevice = DeviceService.layer.pipe(
  Layer.provide(layerServerSettings),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NetService.layer),
);

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(layerWorkspaceEntries),
  Layer.provide(layerKnownWorkspaces),
);

const layerWorkspace = Layer.mergeAll(
  WorkspacePaths.layer,
  layerWorkspaceEntries,
  layerWorkspaceFileSystem,
  WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
  ),
);

const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(T3ProjectFileLoader.layer),
);

const layerServerEnvironment = ServerEnvironment.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerSettings),
);

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerPersistence),
  Layer.provide(layerServerEnvironment),
  Layer.provide(ServerSecretStore.layer),
);

const layerTaskFolders = TaskFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      TaskFolderStore.layer,
      LayoutCommandApprovals.layer,
      ManagedPolicy.layer,
      ProjectStore.layer,
      ProjectionStoreV2.layer,
      VcsProcess.layer,
    ),
  ),
  Layer.provide(layerGitWorkflow),
);

const layerOrchestrationV2Runtime = RuntimeLayer.layerProduction.pipe(
  Layer.provide(
    WorkflowForge.layer.pipe(
      Layer.provide(layerIssueService),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
  Layer.provide(UsageLimitSources.layerResetFallback),
  Layer.provide(layerTaskFolders),
  Layer.provide(ProviderUsageAnalytics.layer),
  Layer.provide(layerCheckpointStore),
  Layer.provide(layerGitWorkflow),
  Layer.provide(
    RunFinalizationService.layerObserver.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
);

const layerOrchestrationApplication = Layer.merge(
  CheckpointDiffQuery.layer,
  NativeChildWorkQuery.layer,
).pipe(Layer.provideMerge(layerCheckpointStore), Layer.provideMerge(layerOrchestrationV2Runtime));

const layerThreadSettlementWorker = Layer.effectDiscard(
  ThreadSettlementService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService), Layer.provide(ProjectionStoreV2.layer));

const layerIdleCompactionWorker = Layer.effectDiscard(
  IdleCompactionService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerBackgroundCompactionWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const service = yield* BackgroundCompactionService.make;
    yield* service.start(orchestrator.streamReactorEvents("withTurnItems"));
  }),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerThreadPullRequestWorker = Layer.effectDiscard(
  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService));

const layerProviderInstallationRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
    const codex = yield* CodexInstallation.CodexInstallation;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* Stream.merge(
      antigravity.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
      codex.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
    ).pipe(
      Stream.runForEach((state) =>
        instances.listInstances.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter((instance) => instance.driverKind === state.driver),
              (instance) => providers.refreshInstance(instance.instanceId),
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

// The desktop app and the background service start the server again after it exits.
const layerServerRestart = Layer.effect(
  DatabaseStorage.ServerRestart,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    // As in runServerCommand, only the desktop app passes a bootstrap token; `serve --mode desktop` by hand has no supervisor.
    const desktopLaunched = config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
    if (!desktopLaunched && !launcher.managed) return null;
    // Stop as a SIGTERM would: runMain's listener interrupts the server, so its shutdown path runs.
    return Effect.sync(() => void process.emit("SIGTERM"));
  }),
);

const layerVmForge = VmForge.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(SourceControlRateLimit.layer),
  Layer.provide(Layer.mergeAll(ProjectionStoreV2.layer, VmBranches.layer)),
);

const layerRuntimeCoreDependenciesBase = Layer.mergeAll(
  ProviderHostPathWatcher.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
  HostTimeZone.layer,
  layerThreadSettlementWorker,
  layerIdleCompactionWorker,
  StorageCleanup.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        ThreadCommandExecutor.layer,
        RuntimeLayer.layerEventSink,
        IdAllocator.layer,
      ),
    ),
  ),
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(layerServerRestart),
  ),
  layerThreadPullRequestWorker,
  KeepAwake.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
  DelegatedTaskAnalytics.layer,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestSyncReactor.layer),
    Layer.provide(layerVmForge),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestWatchReactor.PullRequestWatchReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provide(PullRequestWatchReactor.layer),
    Layer.provide(AgentPullRequestEnds.layer),
    // A reference: without it, watches of VM threads would end by themselves.
    Layer.provide(layerVmForge),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      yield* service.start();
    }),
  ).pipe(Layer.provide(DelegatedTaskQuestionReactor.layer), Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* (yield* OrchestrationMilestones.OrchestrationMilestones).start();
    }),
  ).pipe(Layer.provide(OrchestrationMilestones.layer), Layer.provide(ProjectionStoreV2.layer)),
  ProviderUsageLimitsIngestion.layer,
  layerProviderInstallationRefresh,
  ProviderInstallation.layer,
  ReplayMarkers.layer,
  Layer.effectDiscard(ProjectSettingsOverrideSweep.sweep),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      // A removed or disabled server won't start again to report recovery.
      const changes = yield* settings.subscribeChanges;
      let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      yield* changes.pipe(
        Stream.runForEach((current) => {
          const before = previous;
          previous = current;
          return sessions.clearStartupFailures(({ name, definedBy, projectId }) => {
            if (definedBy === "agent") return isAgentMcpServerOff(current, name);
            if (before === undefined) return false;
            const config = (value: typeof current) =>
              projectId === null
                ? value.mcpServers[name]
                : value.projectSettingsOverrides[projectId]?.mcpServers?.[name];
            return JSON.stringify(config(before)) !== JSON.stringify(config(current));
          });
        }),
        Effect.forkScoped,
      );
    }),
  ),
  VmNetworkProxy.layerPolicy.pipe(
    Layer.provide(VmUserMcp.layer),
    Layer.provide(VmAccess.layer),
    Layer.provide(
      Layer.mergeAll(RuntimeLayer.layerEventSink, ProjectionStoreV2.layer, IdAllocator.layer),
    ),
  ),
  VmClaude.layerBind.pipe(Layer.provide(ProjectionStoreV2.layer)),
  VmStartNotices.layer.pipe(
    Layer.provide(
      Layer.mergeAll(RuntimeLayer.layerEventSink, ProjectionStoreV2.layer, IdAllocator.layer),
    ),
  ),
  VmAccess.layer.pipe(
    Layer.provide(Layer.mergeAll(RuntimeLayer.layerEventSink, ProjectionStoreV2.layer)),
  ),
  VmTaskAccess.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
  VmWorkspaceFiles.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
  VmEditorAccess.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
  VmServers.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
  Layer.mergeAll(VmDelegation.layer, VmCredentials.layer, VmThreads.layer).pipe(
    Layer.provide(Layer.mergeAll(ProjectionStoreV2.layer, VmBranches.layer)),
  ),
  layerVmForge,
).pipe(
  Layer.provideMerge(layerOrchestrationApplication),
  // One hub, which the feeders above and the workflow store inside the runtime publish to.
  Layer.provideMerge(MilestoneHub.layer),
  Layer.provideMerge(Layer.merge(layerTaskFolders, LayoutCommandApprovalWrites.layer)),
  Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
  // Settlement registers queued settle scripts in PendingSettleScripts; storage cleanup reads them.
  Layer.provideMerge(
    VmTaskFiles.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ProjectStore.layer,
          ThreadSearch.layer,
          PendingSettleScripts.layer,
          WrappedService.layer,
        ),
      ),
    ),
  ),
  Layer.provideMerge(Layer.merge(SecretCheck.layer, AppSsh.layer)),
  Layer.provideMerge(SecretResolver.layer),
  // Above the settings it writes when a theme is applied.
  Layer.provideMerge(Layer.merge(EnvironmentTheme.layer, HomeWidgets.layer)),
  Layer.provideMerge(layerServerSettings),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(layerGit),
  Layer.provideMerge(layerVcs),
  Layer.provideMerge(Layer.mergeAll(layerTerminal, layerPreview, layerDevice)),
  Layer.provideMerge(HistoryReads.layer.pipe(Layer.provideMerge(layerPersistence))),
  Layer.provideMerge(Layer.mergeAll(Keybindings.layer, UsageLimitSources.layer)),
  Layer.provideMerge(ProviderRegistry.layer),
  Layer.provideMerge(
    ProviderInstanceRegistryHydration.layer.pipe(
      Layer.provide(SqlitePersistence.layerConfig),
      Layer.provide(layerNativeTelemetry),
    ),
  ),
  // One gate for the server, below hydration so the Claude adapter sees it: layers memoize by
  // reference, so the runtime layer shares it. VMs sit there too, for VM threads' Claude runs,
  // and so they stop only after the provider sessions above them have shut down.
  Layer.provideMerge(Layer.merge(ProviderInstallationGate.layer, layerVmRuntime)),
  // Provider hydration builds the Claude runner, which reports agents to the same scanner the
  // terminal and preview layers share.
  Layer.provideMerge(layerPortScanner),
  Layer.provideMerge(
    Layer.mergeAll(
      AntigravityInstallation.AntigravityInstallation.layer.pipe(
        Layer.provide(layerServerSettings),
      ),
      CodexInstallation.CodexInstallation.layer,
      VendorCliInstallation.layer,
    ),
  ),
);

const layerRuntimeCoreDependencies = layerRuntimeCoreDependenciesBase.pipe(
  Layer.provideMerge(layerPtyAdapter),
  Layer.provideMerge(AcpRegistrySupport.layerFromHost.pipe(Layer.provide(ProviderHostLive.layer))),
  Layer.provideMerge(
    Layer.mergeAll(
      layerProviderEventLoggers,
      ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
      ResetCreditCoordinator.layer,
      ProviderLatestVersions.layer,
      McpProviderSessions.layer,
    ),
  ),
  Layer.provideMerge(
    OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, layerProjectFaviconResolver)),
  Layer.provideMerge(layerRepositoryIdentityResolver),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(layerAuth),
  Layer.provideMerge(Layer.mergeAll(AssetSigner.layer, WorkspacePreviewRevisions.layer)),
  Layer.provideMerge(VmGivenCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
);

const layerRuntimeDependencies = layerRuntimeCoreDependencies.pipe(
  Layer.provideMerge(layerUsage),
  Layer.provideMerge(layerBackground),
  // The same layer the event sink uses; memoized, subscriptions and batch ranking share it.
  Layer.provideMerge(ThreadViewers.layer),
  Layer.provideMerge(layerResourceDiagnostics),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(TriageService.layer.pipe(Layer.provide(GitVcsDriver.layer))),
  // Layers memoize by reference, so this is the same policy the settings layer reads.
  // The event loop monitor reports stalls to analytics, so it is built over it.
  Layer.provideMerge(
    Layer.merge(
      EventLoopMonitor.layer,
      // The receiver is the one the other layers share: a layer is built once per reference.
      HealthTelemetry.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
    ).pipe(
      Layer.provideMerge(
        // The secret store lets analytics read the linked account again after an opt-in.
        AnalyticsService.layer.pipe(
          Layer.provide(ManagedPolicy.layer),
          Layer.provide(layerServerSettings),
          Layer.provide(ServerSecretStore.layer),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerExternalLauncher),
  Layer.provideMerge(RemoteOpenTargets.layer.pipe(Layer.provide(ProcessRunner.layer))),
  Layer.provideMerge(DirectEndpoints.layer.pipe(Layer.provide(layerServerEnvironment))),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  // GitVcsDriver.layer is memoized and some of its build sites live outside this file, so the
  // fetch interval goes in context here, before the first build captures it.
  Layer.provideMerge(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerServerSettings))),
  Layer.provide(NetService.layer),
);

const layerCommandReadiness = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
      startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
    ),
  { global: true },
);

const layerMakeRoutes = Layer.mergeAll(
  Layer.mergeAll(
    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
      Layer.provide(PeerClientPairingHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(PullRequestHttp.layer),
      Layer.provide(PreviewHttp.layer.pipe(Layer.provide(ThreadBrowser.layer))),
      Layer.provide(ProjectHttp.layer),
      Layer.provide(speechHttpApiLayer),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(WebhookRoute.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
    ServerHttp.layerOtlpTracesProxyRoute,
    ServerHttp.layerDesktopReadinessProofRoute,
    ServerHttp.layerAssetRoute,
    ServerHttp.layerAttachmentUploadRoute,
    GuestHttp.layer,
    LinkThreadHttp.layer,
    DeviceHubProxy.layer,
    ServerBrowserStream.routeLayer,
    PreviewTunnel.routeLayer,
    ServerHttp.layerStaticAndDevRoute,
    Ws.layer,
    speechStreamRouteLayer,
    SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,
  ),
  McpGatewayHttp.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        McpSignInNotices.layer.pipe(
          Layer.provide(
            Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
          ),
        ),
      ),
    ),
  ),
  // Built on the route it serves guests with.
  VmNetworkProxy.layerMcpRoute.pipe(
    Layer.provideMerge(McpHttpServer.layer),
    Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
    Layer.provide(McpOAuth.layerMcpClientAuthenticator),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  // Follows delegated tasks running in linked environments, including after a restart.
  Layer.effectDiscard(
    RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((remote) => remote.start())),
  ),
  // Runs moves that waited for a turn to end, and settles any a restart cut short.
  Layer.effectDiscard(
    ThreadHandoff.ThreadHandoff.pipe(Effect.flatMap((handoff) => handoff.start_())),
  ),
  // Shares the WebSocket's ProviderMaintenanceRunner, so its updates queue behind manual ones.
  ProviderAutoUpdate.layer,
).pipe(
  Layer.provide(
    PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
  ),
  // delegate_task to a linked environment, from /mcp and the follower above.
  Layer.provide(RemoteDelegation.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
  // Links agents ask for: shown in a thread from /mcp, answered over WebSocket.
  Layer.provide(PeerLinkRequests.layer),
  // Moving a thread to a linked environment, from Settings, menus and agents,
  // and applying one moved here (t3_thread_import).
  Layer.provide(
    Layer.merge(
      ThreadHandoff.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
      HandoffImport.layer,
    ).pipe(Layer.provideMerge(HandoffGit.layer)),
  ),
  // Share the service so HTTP/WS clients single-flight reads and invalidate each other's cached patches.
  Layer.provide(layerPullRequestService),
  Layer.provide(layerThreadIssueService),
  Layer.provide(layerIssueService),
  // The same activity instance RunExecutionService reports to, by layer memoization.
  Layer.provide(
    ServerBrowser.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          DesktopBrowserChannel.layer,
          PreviewAgentActivity.layer,
          VmBrowsers.layer.pipe(
            Layer.provide([ProjectionStoreV2.layer, DesktopBrowserChannel.layer]),
          ),
        ),
      ),
    ),
  ),
  // The same channel ServerBrowser has, by layer memoization.
  Layer.provide(Layer.merge(PreviewBrowser.layer, DesktopBrowserChannel.layer)),
  // Links to other environments, shared by clients (WebSocket) and agents (/mcp).
  Layer.provide(
    Layer.mergeAll(PeerForwarding.layer, PeerThreadRelay.layer, PeerClientPairing.layer).pipe(
      Layer.provideMerge(PeerMcpClient.layer),
      Layer.provideMerge(PeerLinks.layer),
    ),
  ),
  // Grouped because `.pipe` is only typed up to 20 steps.
  Layer.provide(
    SpeechSynthesisStreams.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          SpeechService.layer.pipe(
            Layer.provide(layerServerSettings),
            Layer.provide(SpeechCleanupTagger.layer),
          ),
          SpeechAligner.layer.pipe(Layer.provideMerge(LocalSpeechSynthesis.layer)),
          MathSpeech.layer,
        ).pipe(Layer.provide(SpeechModelStore.layer)),
      ),
    ),
  ),
  Layer.provide(
    OpenRouterSignIn.layer.pipe(
      Layer.provideMerge(CloudSpeech.layer.pipe(Layer.provide(SecretResolver.layer))),
    ),
  ),
  Layer.provide(layerServerSettings),
  GatewayServe.overRoutes,
  Layer.provide(PreviewAutomationBroker.layer),
  Layer.provide(
    ServerSelfUpdate.layer.pipe(
      Layer.provide(layerDesktopAppUpdate),
      Layer.provide(ServerSecretStore.layer),
    ),
  ),
  Layer.provide(ProviderMaintenanceRunner.layer),
  Layer.provide(layerCommandReadiness),
  Layer.provide(ServerHttp.layerBrowserApiCors),
  Layer.provide(ServerHttp.layerHttpCompression),
);

/** `serverStartup.ts` provides the ownership and prepares the environment these services copy. */
export const layerApplication = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const ownership = yield* ServerOwnership.ServerOwnership;
    // Off under a gateway (cli/config.ts): Tailscale serve would be a way around it.
    const { tailscaleServeEnabled } = config;
    const activation = yield* Deferred.make<void>();
    const awaitActivation = Deferred.await(activation);
    const layerActivation = Layer.succeed(ServerActivation.ServerActivation, awaitActivation);
    const runtimeStateParked = yield* Deferred.make<void>();
    const tailscaleParked = yield* Deferred.make<void>();
    const tailscaleServePublished = yield* Deferred.make<boolean>();
    const routesReady = yield* Deferred.make<void>();
    const layerLauncher = ServiceLauncherClient.layer;

    const layerHttpListening = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const layerDesktopReadySignal = Layer.effectDiscard(
      Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
        yield* startup.awaitCommandReady.pipe(
          Effect.andThen(receiver.announceServerReady),
          Effect.ignore,
          Effect.forkScoped,
        );
      }),
    );
    const layerRuntimeState = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* Deferred.succeed(runtimeStateParked, undefined).pipe(Effect.orDie);
        yield* awaitActivation;
        const { address } = yield* HttpServer.HttpServer;
        const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
        const hostSocket = yield* Effect.serviceOption(HostCliSocket.HostCliSocketPath);
        const state = yield* makePersistedServerRuntimeState({
          config,
          socketPath: Option.getOrUndefined(hostSocket)?.path,
          port: NetAddress.isInetAddress(address) ? address.port : undefined,
          serviceManaged: launcher.managed,
          managedPolicy: yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy),
        });
        yield* ownership
          .publish(state)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist server runtime state", { cause }),
            ),
          );
      }),
    );
    const layerTailscaleServe = tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.gen(function* () {
            yield* Deferred.succeed(tailscaleParked, undefined).pipe(Effect.orDie);
            yield* awaitActivation;
            yield* Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return false;
              }
              return yield* manageTailscaleServe({
                localPort: address.port,
                servePort: config.tailscaleServePort,
                localHost: loopbackUrlHostForAddress(address),
              });
            }).pipe(
              Effect.onExit((exit) =>
                Deferred.succeed(tailscaleServePublished, Exit.isSuccess(exit) && exit.value),
              ),
            );
          }),
        ).pipe(Layer.provide(NetService.layer))
      : Layer.empty;
    const layerRuntimeServices = ServerRuntimeStartup.layerWithOptions({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
      awaitTailscaleServePublished: Deferred.await(tailscaleServePublished),
      awaitAuxiliaryParked: Effect.all(
        [
          Deferred.await(runtimeStateParked),
          Deferred.await(routesReady),
          ...(tailscaleServeEnabled ? [Deferred.await(tailscaleParked)] : []),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(layerRuntimeDependencies), Layer.provide(layerLauncher));

    const layerRoutes = HttpRouter.serve(layerMakeRoutes.pipe(Layer.provide(layerLauncher)), {
      disableLogger: !config.logWebSocketEvents,
      // layerHttpServer logs its socket's real path; this one would name the path it was bound to.
      disableListenLog: ServerConfig.listensOnSocketOnly(config),
      routerConfig: HTTP_ROUTER_CONFIG,
    }).pipe(
      withUntracedRequests,
      withRootRequestSpans,
      Layer.provide(GatewayLink.layer),
      Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)),
    );
    const layerServerApplication = Layer.mergeAll(
      // Discard unused forks before runtime shutdown closes the provider connections.
      layerBackgroundCompactionWorker,
      layerRoutes,
      layerHttpListening,
      layerDesktopReadySignal,
      layerRuntimeState.pipe(Layer.provide(layerLauncher)),
      HeapSnapshot.layer,
    );

    return layerServerApplication.pipe(
      Layer.provideMerge(layerRuntimeServices),
      // Serve and session recovery can shut down together while the HTTP listener still owns its port.
      Layer.merge(layerTailscaleServe),
      // One gateway for the sessions that route through it and the /mcp/up route that serves them.
      Layer.provideMerge(
        CommandRelay.layer.pipe(
          Layer.provideMerge(McpGateway.layer),
          Layer.provideMerge(McpClientOAuth.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        ),
      ),
      Layer.provideMerge(AgentMcpServers.layer.pipe(Layer.provide(layerServerSettings))),
      Layer.provideMerge(McpServerIcons.layer.pipe(Layer.provide(layerServerSettings))),
      Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
      Layer.provide(layerActivation),
      Layer.provideMerge(ServerConfig.layerBound),
      Layer.provideMerge(
        Layer.merge(layerHttpServer, ServiceLauncherClient.layerReportTrialMigrations),
      ),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provide(layerApplicationObservability),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(AgentScopeLive.layer),
      Layer.provideMerge(layerPlatformServices),
      Layer.provideMerge(FeatureFlags.layer),
    );
  }),
);
