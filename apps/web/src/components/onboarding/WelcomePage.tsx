import { useAtomValue } from "@effect/atom-react";
import type {
  AgentSessionProjectCandidate,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScopedProjectRef,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AgentsUnavailable } from "@t3tools/client-runtime/agents-unavailable";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AgentSessionSource,
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  CommandId,
  AuthOrchestrationOperateScope,
  ProviderDriverKind,
  withProviderUsageAccess,
} from "@t3tools/contracts";
import { Link, useBlocker } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FolderSearchIcon,
  BoxIcon,
  KeyRoundIcon,
  PlusIcon,
  SmartphoneIcon,
  TerminalIcon,
} from "lucide-react";
import { msg, T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";

import { MOBILE_APP_PUBLISHED, MOBILE_APP_URL } from "../../branding";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import {
  groupOnboardingProjects,
  partitionOnboardingProjects,
  onboardingProjectKey,
  isNewOnboardingProject,
  resolveOnboardingProjectId,
  type OnboardingProjectGroup,
  splitOnboardingProjectPath,
} from "../../onboarding/projectImport.logic";
import {
  groupWelcomeAgents,
  isBrokenVersion,
  turnedOnInstance,
  welcomeAgentState,
  welcomeOffersPhone,
} from "../../onboarding/welcomePage.logic";
import {
  openSetupAgent,
  setUpInstance,
  welcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import {
  StoredWelcomeImportSelection,
  type WelcomeImportSelection,
  welcomeImportSelectionKey,
} from "../../onboarding/welcomeState";
import { newProjectId } from "../../lib/utils";
import { readProjects, useProjects, waitForProject } from "../../state/entities";
import {
  type EnvironmentPresentation,
  useEnvironment,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import {
  isDriverOffered,
  isDriverUnsupported,
  managedInstanceLocks,
  useManagedPolicy,
} from "../../state/managedPolicy";
import { useAgentsUnavailable } from "../AgentsUnavailable";
import { CommandBlock } from "../CommandBlock";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjectScans } from "../../onboarding/useProjectScans";
import { projectEnvironment } from "../../state/projects";
import { environmentProvidersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { getProviderSummary } from "../settings/providerStatus";
import { AddProviderInstanceDialog } from "../settings/AddProviderInstanceDialog";
import { useDesktopCliCommand } from "../settings/CliCommandSettingsRow";
import {
  useVmAvailabilityStatuses,
  VmAvailabilityList,
  VmCheckAgainButton,
  vmCheckAgainIds,
} from "../settings/VmIsolationSettings";
import { offersVmIsolation } from "../settings/VmIsolationSettings.logic";
import {
  AppSshKeyContent,
  AppSshKeyDescription,
  HostSshAgentContent,
  HostSshAgentDescription,
  useAppSshKey,
} from "../settings/AppSshKeySettings";
import { hostCommandMachine } from "../HostFolderAccessDialog";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AgentRowLayout,
  ReadyMark,
  RowIcon,
  SetupAgentRow,
  useWelcomeSetup,
} from "./WelcomeAgentSetup";
import { ACPRegistryIcon } from "../Icons";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { QRCodeSvg } from "../ui/qr-code";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { cn } from "../../lib/utils";
import { formatRelativeTime } from "../../timestampFormat";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SCAN_LIMIT_MESSAGE = msg(
  "Scan limit reached. Some projects or conversations may be missing.",
);

/**
 * First-run page for one computer: its agents, the projects found in agent history, and the
 * phone app. Every part is optional except one ready agent to start chatting.
 */
export function WelcomePage({
  environmentId,
  onDone,
  onCancel,
  reviewProjects = false,
  setupInstanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDone: (projectRef?: ScopedProjectRef) => void | Promise<void>;
  // Leaves without importing or finishing setup, such as back to Settings.
  readonly onCancel?: (() => void) | undefined;
  readonly reviewProjects?: boolean;
  // An agent to start setting up on arrival, such as from a chat banner's Set up button.
  readonly setupInstanceId?: ProviderInstanceId | undefined;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId) ?? undefined;
  const label = environment?.label ?? gt`this computer`;
  const { readyCount } = useWelcomeAgents(environmentId);
  const agentReady = readyCount > 0;
  const agentsUnavailable = useAgentsUnavailable(environment);
  // Projects and the phone wait for an agent, unless Settings opened the page to import projects.
  const projectsOpen = agentReady || reviewProjects;
  // The phone and `t3` on PATH belong to the primary computer, so only it offers them.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimary = primaryEnvironmentId === environmentId;
  // A sandboxed server has no ~/.ssh, so Git over SSH needs the app key or the host agent.
  const serverConfig = useAtomValue(welcomeServerConfigAtom(environmentId));
  const sandboxed = serverConfig?.sandboxMode;
  // The sandbox's agent history is its own and starts empty, and any folder it named would be
  // outside the sandbox anyway, so a sandboxed server offers no import.
  const offersImport = sandboxed !== true;
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const showPhone = welcomeOffersPhone({
    isPrimary,
    canPair: canReadAccess && canWriteAccess,
    policy: useManagedPolicy(environmentId),
  });
  const [storedSelection, storeSelection] = useLocalStorage(
    welcomeImportSelectionKey(environmentId),
    null,
    StoredWelcomeImportSelection,
  );
  // Agent history is read only after the user asks: a saved selection or the Settings import shortcut.
  const [scanRequested, setScanRequested] = useState(
    () => storedSelection !== null || reviewProjects,
  );
  const scans = useProjectScans(scanRequested && offersImport ? [environmentId] : []);
  // The page keeps its own copy, so a failed write (a full quota) cannot undo a choice.
  const [importSelection, setImportSelectionState] = useState(storedSelection);
  const setImportSelection = (next: WelcomeImportSelection | null) => {
    setImportSelectionState(next);
    storeSelection(next);
  };
  const [isImporting, setIsImporting] = useState(false);
  // True from Start until the landing; leaving earlier would drop the import or the landing.
  const holdPageRef = useRef(false);
  useBlocker({
    shouldBlockFn: () => {
      if (!holdPageRef.current) return false;
      toastManager.add({
        id: "welcome-finishing",
        type: "info",
        title: gt`Finishing setup`,
        description: gt`One moment.`,
      });
      return true;
    },
    // Electron cancels a quit silently when unload is blocked. A later visit resumes the import.
    enableBeforeUnload: false,
  });
  const finishingPromiseRef = useRef<Promise<boolean> | null>(null);
  // Starting before the project list loads, or while it is hidden, keeps saved picks, such as an
  // import a quit cut short.
  const keepChoicesRef = useRef(false);
  const completionErrorToastIdRef = useRef<ReturnType<typeof toastManager.add> | null>(null);
  const finish = (projectRef?: ScopedProjectRef, importWarning?: string) => {
    if (finishingPromiseRef.current !== null) return finishingPromiseRef.current;
    if (completionErrorToastIdRef.current !== null) {
      toastManager.close(completionErrorToastIdRef.current);
      completionErrorToastIdRef.current = null;
    }

    holdPageRef.current = true;
    const completion = completeOnboarding()
      .then(async () => {
        if (completionErrorToastIdRef.current !== null) {
          toastManager.close(completionErrorToastIdRef.current);
          completionErrorToastIdRef.current = null;
        }
        // Release before onDone so its own navigation is not blocked.
        holdPageRef.current = false;
        await onDone(projectRef);
        if (!keepChoicesRef.current) setImportSelection(null);
        if (importWarning) {
          toastManager.add({
            type: "warning",
            title: gt`Some projects were not imported`,
            description: importWarning,
            timeout: 0,
          });
        }
        return true;
      })
      .catch(() => {
        holdPageRef.current = false;
        const errorToast = {
          type: "error",
          title: gt`Could not finish setup`,
          description: gt`Your settings could not be saved. Try again.`,
        } as const;
        if (completionErrorToastIdRef.current === null) {
          completionErrorToastIdRef.current = toastManager.add(errorToast);
        } else {
          toastManager.update(completionErrorToastIdRef.current, errorToast);
        }
        return false;
      })
      .finally(() => {
        if (finishingPromiseRef.current === completion) {
          finishingPromiseRef.current = null;
        }
      });
    finishingPromiseRef.current = completion;
    return completion;
  };
  const projectImport = useProjectImport({
    scans,
    importSelection,
    onImportSelectionChange: setImportSelection,
    isImporting,
    setIsImporting,
    holdPageRef,
    onDone: finish,
  });
  // Without import permission, or while the projects are hidden, starting skips them.
  const selected =
    projectImport.canWrite && projectsOpen && offersImport ? projectImport.selected : [];
  const newCount = selected.filter(projectImport.isNew).length;
  const start = () => {
    keepChoicesRef.current =
      scans.some((scan) => scan.data === null) ||
      (!projectsOpen && projectImport.selected.length > 0);
    if (selected.length === 0) {
      projectImport.finishAfterImport();
      return;
    }
    // Stored now, so after a restart mid-import these stay checked even once they exist.
    projectImport.setSelectedKeys(new Set(selected.map((candidate) => candidate.key)));
    void projectImport.runImport(selected);
  };
  const cancelable = onCancel !== undefined;
  const cancel = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (isImporting || holdPageRef.current) return;
    onCancel?.();
  });
  // On window so popups and the sign-in terminal, which handle Escape on document, go first.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for Escape anywhere on the page, including with nothing focused
  useEffect(() => {
    if (!cancelable) return;
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [cancelable]);

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20">
            <AgentsSection
              environmentId={environmentId}
              label={label}
              isPrimary={isPrimary}
              setupInstanceId={setupInstanceId}
              agentsUnavailable={agentsUnavailable}
              onImportSourceEnabled={() => scans[0]?.refresh()}
            />
            {environment !== undefined &&
            agentsUnavailable === null &&
            offersVmIsolation(environment.serverConfig?.vmAvailability) ? (
              <VmSection environment={environment} />
            ) : null}
            {projectsOpen && offersImport ? (
              <div id={`projects:${environmentId}`}>
                {scanRequested ? (
                  <ProjectsSection
                    environmentId={environmentId}
                    scan={scans[0]}
                    projectImport={projectImport}
                    isImporting={isImporting}
                    initiallyReviewing={reviewProjects}
                  />
                ) : (
                  <FindProjectsSection
                    environmentId={environmentId}
                    disabled={isImporting}
                    onFind={() => {
                      setScanRequested(true);
                      // Stored with no choices yet, so a visit to Settings does not ask again.
                      setImportSelection({ knownKeys: [], keys: [], optedOut: false });
                    }}
                  />
                )}
              </div>
            ) : null}
            {projectsOpen && sandboxed === true && environment !== undefined ? (
              <SshSection
                environmentId={environmentId}
                machine={hostCommandMachine(environment, primaryEnvironmentId)}
              />
            ) : null}
            {projectsOpen && showPhone ? <PhoneSection /> : null}
            <p className="mt-4 text-xs text-muted-foreground">
              <T>
                T3 Code loads website icons, model prices, and version information from the
                internet.{" "}
                <Link
                  to="/settings/maintenance"
                  hash="non-essential-connections"
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  Privacy settings
                </Link>
              </T>
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
              {projectsOpen || !offersImport ? (
                <span />
              ) : (
                <span className="text-sm text-muted-foreground/60">
                  {gt`Projects · after your first agent is ready`}
                </span>
              )}
              <div className="flex items-center gap-3">
                {onCancel === undefined ? null : (
                  <InlineButton tone="muted" disabled={isImporting} onClick={onCancel}>
                    <T context="verb, leaves without importing">Back</T>
                  </InlineButton>
                )}
                {agentReady ? null : (
                  <InlineButton tone="muted" disabled={isImporting} onClick={start}>
                    <T>Start without an agent</T>
                  </InlineButton>
                )}
                <Button disabled={!agentReady || isImporting} onClick={start}>
                  {isImporting
                    ? selected.length > 0
                      ? gt`Importing…`
                      : gt`Starting…`
                    : newCount > 0
                      ? gt`${plural(
                          { count: newCount },
                          {
                            one: part`Import ${{ count: newCount }} project and start`,
                            other: part`Import ${{ count: newCount }} projects and start`,
                          },
                        )}`
                      : gt({ context: "verb, finishes setup" })`Start`}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

/** A bright first sentence and a muted second one, as on the phone's Welcome. */
function WelcomeHeadline({
  readyCount,
  canRunAgents,
  label,
  action,
}: {
  readonly readyCount: number;
  readonly canRunAgents: boolean;
  // Another computer's name; the primary computer needs none.
  readonly label: string | null;
  // Sits at the end of the headline, such as Set up all.
  readonly action: ReactNode;
}) {
  const gt = useGT();
  const [bright, muted] =
    readyCount > 0 && !canRunAgents
      ? [gt`Almost there.`, gt`Agents need VMs to run.`]
      : readyCount > 0
        ? [
            gt`You're set.`,
            gt`${plural(
              { count: readyCount },
              {
                one: part`${{ count: readyCount }} agent ready.`,
                other: part`${{ count: readyCount }} agents ready.`,
              },
            )}`,
          ]
        : [
            label === null
              ? gt`Set up your agents.`
              : gt`Set up your agents on ${{ computer: label }}.`,
            gt`Install, sign in, paste a code.`,
          ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">
        {bright} <span className="text-muted-foreground">{muted}</span>
      </h1>
      {action}
    </div>
  );
}

// Each part of the page is one band: its label on the left, its rows on the right.
function WelcomeSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:justify-start">
        <h2 className="text-sm leading-10 text-muted-foreground">{title}</h2>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

type WelcomeServerConfig = Pick<
  ServerConfig,
  "environment" | "managedPolicy" | "sandboxMode" | "settings"
>;

const welcomeServerConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): WelcomeServerConfig | null => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const previous = Option.getOrNull(get.self<WelcomeServerConfig | null>());
    if (
      previous !== null &&
      previous.environment === config.environment &&
      previous.managedPolicy === config.managedPolicy &&
      previous.sandboxMode === config.sandboxMode &&
      previous.settings === config.settings
    ) {
      return previous;
    }
    return {
      environment: config.environment,
      settings: config.settings,
      ...(config.managedPolicy !== undefined ? { managedPolicy: config.managedPolicy } : {}),
      ...(config.sandboxMode !== undefined ? { sandboxMode: config.sandboxMode } : {}),
    };
  }).pipe(Atom.withLabel(`web-welcome-server-config:${environmentId}`)),
);

// Shared by the page (to enable Start) and the agents section, so both agree on what is ready.
function useWelcomeAgents(environmentId: EnvironmentId) {
  const providers = useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId));
  const serverConfig = useAtomValue(welcomeServerConfigAtom(environmentId));
  return {
    providers,
    serverConfig,
    ...groupWelcomeAgents(
      providers,
      serverConfig?.settings,
      agentName,
      (provider) => isDriverOffered(serverConfig, provider.driver),
      (provider) => isDriverUnsupported(serverConfig, provider.driver),
    ),
  };
}

const isImportSource = Schema.is(AgentSessionSource);

const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

/** The headline, with Set up all, and the agents: one first-class agent open at a time. */
function AgentsSection({
  environmentId,
  label,
  isPrimary,
  setupInstanceId,
  agentsUnavailable,
  onImportSourceEnabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly setupInstanceId: ProviderInstanceId | undefined;
  // Why no agent can run here yet; fixing it comes before the agents.
  readonly agentsUnavailable: AgentsUnavailable | null;
  // The project scan only reads agents that are on, so turning one on can find more history.
  readonly onImportSourceEnabled: () => void;
}) {
  const { serverConfig, checking, readyCount, firstClass, found, available, unsupported } =
    useWelcomeAgents(environmentId);
  const gt = useGT();
  const m = useMessages();
  const managedPolicy = useManagedPolicy(environmentId);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const [moreOpen, setMoreOpen] = useState<boolean | null>(null);
  const [addingProvider, setAddingProvider] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment to refresh its provider list when the environment changes
  useEffect(() => {
    void refreshProviders({ environmentId, input: {} });
  }, [environmentId, refreshProviders]);

  // Opened once the finished checks find nothing, since adding an agent is then the task. A first
  // status can be wrong, so this waits for the checks, and a later check never closes it.
  if (moreOpen === null && !checking && found.length === 0 && firstClass.length === 0) {
    setMoreOpen(true);
  }
  const showMore = moreOpen ?? false;
  const acpAllowed = isDriverOffered(serverConfig, ACP_REGISTRY_DRIVER_KIND);
  const settings = serverConfig?.settings;
  const stateOf = (provider: ServerProvider) => welcomeAgentState(provider, settings);
  const setupModeLocked = (provider: ServerProvider) =>
    managedInstanceLocks(managedPolicy, provider.driver, m)?.configKeys.has("setupMode") ?? false;
  const stepOf = (provider: ServerProvider) =>
    welcomeSetupStep(provider, settings, setupModeLocked(provider));
  // Set up reads the computer's latest config, since it can run long after a render.
  const readConfig = () => appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));

  // Turn on only enables the agent; Set up also moves a ChatGPT account instance to the CLI.
  const turnOn = async (provider: ServerProvider, setUp: boolean) => {
    const config = readConfig();
    if (config === null) return false;
    const instance = config.settings.providerInstances[provider.instanceId] ?? {
      driver: provider.driver,
    };
    const result = await persistProviderInstance({
      operation: "upsert",
      instanceId: provider.instanceId,
      instance: setUp
        ? setUpInstance(instance, setupModeLocked(provider))
        : turnedOnInstance(instance),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not turn on ${{ agent: agentName(provider) }}`,
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      }
      return false;
    }
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });
    if (isImportSource(provider.driver)) onImportSourceEnabled();
    return true;
  };

  const setup = useWelcomeSetup({
    environmentId,
    setupModeLocked,
    turnOn: (provider) => turnOn(provider, true),
    finished: (instanceId) =>
      firstClass.some(
        (provider) => provider.instanceId === instanceId && stepOf(provider) === "done",
      ),
  });
  const canSetUp = canManageProviders && serverConfig !== null;
  const toSetUp = firstClass.filter((provider) => stepOf(provider) !== "done");
  const needsWork = (instanceId: ProviderInstanceId) =>
    toSetUp.some((provider) => provider.instanceId === instanceId);
  const openId = openSetupAgent(setup.queue, needsWork);

  // A chat banner's Set up opens this page to set up its agent; that waits for the agent's status.
  const bannerSetupStartedRef = useRef(false);
  const bannerAgentListed = firstClass.some((provider) => provider.instanceId === setupInstanceId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the Set up a chat banner asked for once the agent's status has loaded
  useEffect(() => {
    if (bannerSetupStartedRef.current || setupInstanceId === undefined) return;
    if (!canSetUp || !bannerAgentListed) return;
    bannerSetupStartedRef.current = true;
    setup.start([setupInstanceId]);
  }, [bannerAgentListed, canSetUp, setup, setupInstanceId]);

  const settingsAction = (provider: ServerProvider, actionLabel: string) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: actionLabel }}: ${{ agent: agentName(provider) }}`}
      render={
        <Link
          to="/settings/providers"
          search={{ environmentId, instanceId: provider.instanceId }}
        />
      }
    >
      {actionLabel}
    </Button>
  );

  // One action per agent, the same in the list and in the grid.
  const actionFor = (provider: ServerProvider) => {
    const state = stateOf(provider);
    const name = agentName(provider);
    if (state === "disabled") {
      return (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Turn on: ${{ agent: name }}`}
          disabled={!canManageProviders || serverConfig === null}
          onClick={() => void turnOn(provider, false)}
        >
          <T>Turn on</T>
        </Button>
      );
    }
    // Settings updates a broken CLI the way it was installed, including a custom binary path.
    if (isBrokenVersion(provider))
      return settingsAction(provider, gt({ context: "verb, updates an agent CLI" })`Update`);
    return settingsAction(
      provider,
      state === "signIn" ? gt`Sign in` : state === "attention" ? gt`Details` : gt`Set up`,
    );
  };

  const everyAgent = [...firstClass, ...found, ...available];
  // With rows above it, the fold only adds agents; alone, it is where setup starts.
  const listsAgents = firstClass.length > 0 || found.length > 0;
  const notes = [
    !canManageProviders &&
    (acpAllowed ||
      toSetUp.length > 0 ||
      everyAgent.some((provider) => stateOf(provider) === "disabled"))
      ? gt`This connection cannot manage agents.`
      : null,
  ].filter((note) => note !== null);

  return (
    <>
      <WelcomeHeadline
        readyCount={readyCount}
        canRunAgents={agentsUnavailable === null}
        label={isPrimary ? null : label}
        action={
          toSetUp.length > 1 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={
                !canSetUp || toSetUp.every((provider) => setup.queue.includes(provider.instanceId))
              }
              onClick={() => setup.start(toSetUp.map((provider) => provider.instanceId))}
            >
              <T>Set up all</T>
            </Button>
          ) : null
        }
      />
      {serverConfig?.sandboxMode === true && readyCount === 0 ? <SandboxNotice /> : null}
      {isPrimary && readyCount === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">
          <T>
            Only want to use agents on other computers? Skip this: choose Start without an agent,
            then add them in Settings → Environments.
          </T>
        </p>
      ) : null}
      <div className="mt-10 border-t border-border/60">
        {agentsUnavailable === null ? null : (
          <VmBlockedSection environmentId={environmentId} state={agentsUnavailable} />
        )}
        <WelcomeSection title={gt`Agents`}>
          {firstClass.map((provider) => (
            <SetupAgentRow
              key={provider.instanceId}
              environmentId={environmentId}
              provider={provider}
              settings={settings}
              phase={stepOf(provider)}
              open={openId === provider.instanceId}
              waiting={
                openId !== provider.instanceId &&
                setup.queue.includes(provider.instanceId) &&
                needsWork(provider.instanceId)
              }
              primary={toSetUp[0] === provider && openId === null}
              canSetUp={canSetUp}
              platform={serverConfig?.environment.platform.os ?? "unknown"}
              setup={setup}
              settingsLink={(actionLabel) => settingsAction(provider, actionLabel)}
            />
          ))}
          {found.map((provider) => (
            <AgentRow
              key={provider.instanceId}
              provider={provider}
              state={stateOf(provider)}
              action={actionFor(provider)}
            />
          ))}
          {checking && firstClass.length === 0 && found.length === 0 ? (
            <p className="text-sm leading-10 text-muted-foreground">
              <T>
                Checking <Var>{label}</Var>…
              </T>
            </p>
          ) : null}
          {notes.map((note) => (
            <p key={note} className="pl-8 text-xs text-muted-foreground">
              {note}
            </p>
          ))}
          <Collapsible open={showMore} onOpenChange={setMoreOpen}>
            <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
              <RowIcon>
                <PlusIcon className="size-4" />
              </RowIcon>
              <span
                className={cn(
                  "text-sm group-hover:text-foreground",
                  listsAgents ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {listsAgents ? gt`Add more agents` : gt`Set up an agent`}
              </span>
              {showMore ? null : (
                <AgentLogoStack providers={[...available, ...unsupported]} acp={acpAllowed} />
              )}
              <ChevronDownIcon className="ml-auto size-4 text-muted-foreground group-data-panel-open:rotate-180" />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
                {available.map((provider) => (
                  <AgentRow
                    key={provider.instanceId}
                    provider={provider}
                    state={stateOf(provider)}
                    compact
                    action={actionFor(provider)}
                  />
                ))}
                {unsupported.map((provider) => (
                  <AgentRowLayout
                    key={provider.instanceId}
                    provider={provider}
                    compact
                    muted
                    detail={null}
                    trailing={
                      <span className="text-xs text-muted-foreground">
                        <T>Not supported here yet</T>
                      </span>
                    }
                  />
                ))}
              </div>
              {acpAllowed ? (
                <div className="flex min-h-9 items-center gap-3">
                  <RowIcon>
                    <ACPRegistryIcon className="size-4" />
                  </RowIcon>
                  <span className="min-w-0 flex-1 text-sm text-muted-foreground">
                    <T>More agents in the ACP Registry</T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canManageProviders}
                    onClick={() => setAddingProvider(true)}
                  >
                    <T>Browse</T>
                  </Button>
                </div>
              ) : null}
            </CollapsiblePanel>
          </Collapsible>
          {isPrimary ? <CliPathSetup /> : null}
          {addingProvider ? (
            <AddProviderInstanceDialog
              open
              environmentId={environmentId}
              environmentLabel={label}
              showMoreProviders
              onOpenChange={setAddingProvider}
              offerChatGptAccount={false}
              onCreated={(_instanceId, driver) => {
                void refreshProviders({ environmentId, input: {} });
                // A new Claude Code, Codex, or Pi instance can bring more history to import.
                if (isImportSource(driver)) onImportSourceEnabled();
              }}
            />
          ) : null}
        </WelcomeSection>
      </div>
    </>
  );
}

// Users with Claude already set up expect it to be found; the sandbox can't see it.
function SandboxNotice() {
  return (
    <p className="mt-2 text-sm text-muted-foreground">
      <T>
        F10 Code runs in the Flatpak sandbox, so it can't use the Claude already on your computer.
        Install it and sign in here.
      </T>
    </p>
  );
}

// A quiet preview of what the fold holds; the names are inside it.
function AgentLogoStack({
  providers,
  acp,
}: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly acp: boolean;
}) {
  if (providers.length === 0 && !acp) return null;
  return (
    <span className="flex items-center gap-2 opacity-60 grayscale" aria-hidden>
      {providers.slice(0, 6).map((provider) => (
        <ProviderInstanceIcon
          key={provider.instanceId}
          driverKind={provider.driver}
          displayName={agentName(provider)}
          iconClassName="size-3.5"
        />
      ))}
      {acp ? <ACPRegistryIcon className="size-3.5" /> : null}
    </span>
  );
}

/** Asks before reading agent history: one click finds projects and can also allow usage stats. */
function FindProjectsSection({
  environmentId,
  disabled,
  onFind,
}: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
  readonly onFind: () => void;
}) {
  const gt = useGT();
  const { label: importSourcesLabel, count: importSourceCount } =
    useImportSourcesLabel(environmentId);
  const { providers, serverConfig } = useWelcomeAgents(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [includeUsage, setIncludeUsage] = useState(true);
  const usageCheckboxId = `welcome-usage-access-${environmentId}`;
  const find = async () => {
    onFind();
    if (!includeUsage || !serverConfig) return;
    const results = await Promise.all(
      (providers ?? []).flatMap((provider) => {
        if (!provider.enabled || !isImportSource(provider.driver)) return [];
        const instance = serverConfig.settings.providerInstances[provider.instanceId];
        if (instance?.usageAccess !== undefined) return [];
        return [
          persistProviderInstance({
            operation: "upsert",
            instanceId: provider.instanceId,
            instance: withProviderUsageAccess(instance, provider.driver, "allowed"),
          }),
        ];
      }),
    );
    // Discovery goes ahead either way; Usage asks again for any agent that did not save.
    if (results.some((result) => result._tag === "Failure" && !isAtomCommandInterrupted(result))) {
      toastManager.add({ type: "error", title: gt`Could not save usage access` });
    }
  };
  if (importSourceCount === 0) return null;
  return (
    <WelcomeSection title={gt`Projects`}>
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 py-1">
        <RowIcon>
          <FolderSearchIcon className="size-4" />
        </RowIcon>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            <T>Bring in your projects</T>
          </span>
          <span className="block text-xs text-muted-foreground">
            <T>
              T3 Code can read your <Var>{importSourcesLabel}</Var> session history to find the
              folders you worked in, and their git remotes.
            </T>
          </span>
        </span>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => void find()}>
          <T>Find my projects</T>
        </Button>
      </div>
      <label htmlFor={usageCheckboxId} className="flex items-center gap-3 py-1 ps-8 text-xs">
        <RowIcon>
          <Checkbox
            id={usageCheckboxId}
            checked={includeUsage}
            disabled={disabled}
            onCheckedChange={(checked) => setIncludeUsage(Boolean(checked))}
          />
        </RowIcon>
        <span className="text-muted-foreground">
          <T>
            Also show my usage stats from these agents, which can read their sign-in to check limits
          </T>
        </span>
      </label>
    </WelcomeSection>
  );
}

function ProjectsSection({
  environmentId,
  scan,
  projectImport,
  isImporting,
  initiallyReviewing,
}: {
  readonly environmentId: EnvironmentId;
  readonly scan: ReturnType<typeof useProjectScans>[number] | undefined;
  readonly projectImport: ReturnType<typeof useProjectImport>;
  readonly isImporting: boolean;
  readonly initiallyReviewing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { label: importSourcesLabel } = useImportSourcesLabel(environmentId);
  const [reviewing, setReviewing] = useState(initiallyReviewing);
  const {
    canWrite,
    candidates,
    isNew,
    recent,
    selected,
    selectedKeys,
    setSelectedKeys,
    visibleImportError,
  } = projectImport;
  if (scan === undefined) return null;
  if (scan.isPending && candidates.length === 0) {
    return (
      <WelcomeSection title={gt`Projects`}>
        <p className="text-sm leading-10 text-muted-foreground">
          <T>
            Looking for projects in your <Var>{importSourcesLabel}</Var> history…
          </T>
        </p>
      </WelcomeSection>
    );
  }
  const retry = (
    <Button variant="ghost" size="sm" onClick={scan.refresh}>
      <T>Retry</T>
    </Button>
  );
  if (scan.error !== null && candidates.length === 0) {
    return (
      <WelcomeSection title={gt`Projects`}>
        <div
          role="alert"
          className="flex min-h-10 items-center justify-between gap-3 text-sm text-muted-foreground"
        >
          <span>{gt`Could not check projects. ${{ error: scan.error }}`}</span>
          {retry}
        </div>
      </WelcomeSection>
    );
  }
  if (candidates.length === 0) {
    return (
      <WelcomeSection title={gt`Projects`}>
        <p className="text-sm leading-10 text-muted-foreground" role="status">
          {scan.data?.truncated ? (
            m(SCAN_LIMIT_MESSAGE)
          ) : (
            <T>
              No projects found in your <Var>{importSourcesLabel}</Var> history.
            </T>
          )}
        </p>
      </WelcomeSection>
    );
  }

  const allKeys = candidates.map((candidate) => candidate.key);
  // Checking the box picks recent new projects, else any new ones, else everything listed.
  const fresh = candidates.filter(isNew);
  const defaultKeys = (recent.length > 0 ? recent : fresh.length > 0 ? fresh : candidates).map(
    (candidate) => candidate.key,
  );
  const partial =
    selected.length > 0 &&
    selected.length < candidates.length &&
    !(selected.length === defaultKeys.length && defaultKeys.every((key) => selectedKeys.has(key)));
  return (
    <WelcomeSection title={gt`Projects`}>
      <div className="flex min-h-10 items-center gap-3 py-1">
        <label className="flex min-w-0 flex-1 items-center gap-3">
          <RowIcon>
            <Checkbox
              checked={canWrite && selected.length > 0}
              indeterminate={canWrite && partial}
              disabled={isImporting || !canWrite}
              onCheckedChange={(checked) =>
                setSelectedKeys(new Set(checked ? defaultKeys : []), { optedOut: !checked })
              }
            />
          </RowIcon>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              {canWrite && selected.length > 0
                ? gt`${plural(
                    { count: selected.length },
                    {
                      one: part`Import ${{ count: selected.length }} project`,
                      other: part`Import ${{ count: selected.length }} projects`,
                    },
                  )}`
                : gt`Import projects`}
            </span>
            <span className="block text-xs text-muted-foreground">
              <T>
                From your <Var>{importSourcesLabel}</Var> history
              </T>
            </span>
          </span>
        </label>
        {canWrite ? (
          <Button
            variant="ghost-muted"
            size="xs"
            aria-expanded={reviewing}
            onClick={() => setReviewing((open) => !open)}
          >
            {reviewing
              ? gt`Hide`
              : gt`${plural(
                  { count: candidates.length },
                  {
                    one: part`Review all ${{ count: candidates.length }}`,
                    other: part`Review all ${{ count: candidates.length }}`,
                  },
                )}`}
            <ChevronDownIcon className={cn("size-3.5", reviewing && "rotate-180")} />
          </Button>
        ) : null}
      </div>
      {reviewing && canWrite ? (
        // The negative margin lines the list's checkboxes up with the one above it.
        <fieldset className="-mx-1.5 mt-1 min-w-0" disabled={isImporting}>
          <div className="flex items-center justify-between gap-3 px-2 text-xs text-muted-foreground">
            <span role="status">
              {gt`${plural(
                { selected: selected.length },
                {
                  one: part`${{ selected: selected.length }} of ${{ total: candidates.length }} selected`,
                  other: part`${{ selected: selected.length }} of ${{ total: candidates.length }} selected`,
                },
              )}`}
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="xs"
                disabled={selected.length === candidates.length}
                onClick={() => setSelectedKeys(new Set(allKeys))}
              >
                <T>Select all</T>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={selected.length === 0}
                onClick={() => setSelectedKeys(new Set(), { optedOut: true })}
              >
                <T>Select none</T>
              </Button>
            </div>
          </div>
          <ScrollArea scrollFade className="mt-1 h-auto max-h-80">
            <div className="space-y-0.5 pr-3">
              <ImportCandidateList
                candidates={candidates}
                selectedKeys={selectedKeys}
                onSelectionChange={setSelectedKeys}
              />
            </div>
          </ScrollArea>
        </fieldset>
      ) : null}
      {scan.data?.truncated ? (
        <p className="pl-8 text-xs text-muted-foreground" role="status">
          {m(SCAN_LIMIT_MESSAGE)}
        </p>
      ) : null}
      {scan.error !== null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 pl-8 text-sm text-muted-foreground"
        >
          <span>{gt`Could not check projects again. ${{ error: scan.error }}`}</span>
          {retry}
        </div>
      ) : null}
      {visibleImportError ? (
        <p className="pt-1 pl-8 text-sm text-destructive">{m(visibleImportError)}</p>
      ) : null}
    </WelcomeSection>
  );
}

function SshSection({
  environmentId,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { allowed, state } = useAppSshKey(environmentId);
  const key = state.kind === "ready" ? state.key : null;
  // The app key alone can't tell whether a Git host trusts it; a connected host agent can sign.
  const connected = key?.hostAgentConnected === true;
  return (
    <WelcomeSection title={gt`SSH`}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-h-10 items-center gap-3 py-1">
          <RowIcon>
            <KeyRoundIcon className="size-4" />
          </RowIcon>
          <div className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              <T>Use Git and SSH with your keys</T>
            </span>
            {connected ? (
              <div className="text-xs leading-relaxed text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <ReadyMark />
                  <span>· {gt`Your SSH agent`}</span>
                </span>
              </div>
            ) : null}
          </div>
          <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
            {open ? gt`Hide` : connected ? gt`Details` : gt`Set up`}
            <ChevronDownIcon className={cn("size-3.5", open && "rotate-180")} />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <ol className="space-y-5 pt-2 pb-3 pl-8">
            <SetupStep step={1}>
              <p className="text-sm text-foreground">
                <AppSshKeyDescription />
              </p>
              <div className="w-full">
                <AppSshKeyContent allowed={allowed} state={state} />
              </div>
            </SetupStep>
            {key === null ? null : (
              <SetupStep step={2}>
                <p className="text-sm text-foreground">
                  <HostSshAgentDescription connected={key.hostAgentConnected} />
                </p>
                <div className="w-full">
                  <HostSshAgentContent sshKey={key} machine={machine} />
                </div>
              </SetupStep>
            )}
          </ol>
        </CollapsiblePanel>
      </Collapsible>
    </WelcomeSection>
  );
}

/** The VMs band while no VM can start: always open, since no agent runs until it is fixed. */
function VmBlockedSection({
  environmentId,
  state,
}: {
  readonly environmentId: EnvironmentId;
  readonly state: AgentsUnavailable;
}) {
  const gt = useGT();
  return (
    <WelcomeSection title={gt`VMs`}>
      <div className="flex min-h-10 items-center gap-3 py-1">
        <RowIcon>
          <CircleAlertIcon aria-hidden className="size-4 text-warning" />
        </RowIcon>
        <div className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            <T>Run agents in isolated VMs</T>
          </span>
          <span className="block text-xs leading-relaxed text-warning-foreground">
            {state.title}
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-3 pt-2 pb-3 pl-8 text-sm text-muted-foreground">
        <p>{state.reason}</p>
        {state.fix === null ? null : <p>{state.fix}</p>}
        {state.command === null ? null : <CommandBlock command={state.command} wrap />}
        <div className="flex flex-wrap items-center gap-2">
          <VmCheckAgainButton environmentIds={[environmentId]} />
          <Button size="sm" variant="ghost-muted" render={<Link to="/settings/vm-threads" />}>
            <T>More VM settings</T>
          </Button>
        </div>
      </div>
    </WelcomeSection>
  );
}

function VmSection({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const statuses = useVmAvailabilityStatuses([environment]);
  const ready = statuses.every((status) => status.reason === null);
  const checkAgainIds = vmCheckAgainIds(statuses);
  return (
    <WelcomeSection title={gt`VMs`}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-h-10 items-center gap-3 py-1">
          <RowIcon>
            <BoxIcon className="size-4" />
          </RowIcon>
          <div className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              <T>Run agents in isolated VMs</T>
            </span>
            {ready ? (
              <div className="text-xs leading-relaxed text-muted-foreground">
                <ReadyMark />
              </div>
            ) : null}
          </div>
          <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
            {open ? gt`Hide` : ready ? gt`Details` : gt`Set up`}
            <ChevronDownIcon className={cn("size-3.5", open && "rotate-180")} />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <div className="flex flex-col items-start gap-3 pt-2 pb-3 pl-8 text-sm text-muted-foreground">
            <VmAvailabilityList statuses={statuses} />
            <div className="flex flex-wrap items-center gap-2">
              {checkAgainIds.length > 0 ? (
                <VmCheckAgainButton environmentIds={checkAgainIds} />
              ) : null}
              <Button size="sm" variant="ghost-muted" render={<Link to="/settings/vm-threads" />}>
                <T>More VM settings</T>
              </Button>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </WelcomeSection>
  );
}

function PhoneSection() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <WelcomeSection title={gt`Phone`}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-h-10 items-center gap-3 py-1">
          <RowIcon>
            <SmartphoneIcon className="size-4" />
          </RowIcon>
          <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
            <T>Use T3 Code on your phone</T>
          </span>
          <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
            {open ? gt`Hide` : gt`Set up`}
            <ChevronDownIcon className={cn("size-3.5", open && "rotate-180")} />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <div className="flex items-center gap-8 pt-2 pb-3 pl-8">
            <ol className="min-w-0 flex-1 space-y-5">
              <SetupStep step={1}>
                <p className="text-sm text-foreground">
                  {MOBILE_APP_PUBLISHED ? (
                    <T>Scan with your phone to get the T3 Code app.</T>
                  ) : (
                    <T>The mobile app isn't published yet, so build and install it yourself.</T>
                  )}
                </p>
              </SetupStep>
              <SetupStep step={2}>
                <PhonePairing />
              </SetupStep>
            </ol>
            {/* One code for both stores: the link opens the store that matches the phone. */}
            {MOBILE_APP_PUBLISHED ? (
              <div className="shrink-0 rounded-lg bg-white p-1.5">
                <QRCodeSvg
                  value={MOBILE_APP_URL}
                  size={124}
                  level="M"
                  marginSize={2}
                  title={gt`T3 Code app for iPhone and Android`}
                />
              </div>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </WelcomeSection>
  );
}

function SetupStep({ step, children }: { readonly step: number; readonly children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="w-3 shrink-0 text-sm text-muted-foreground tabular-nums">{step}</span>
      <div className="flex min-w-0 flex-col items-start gap-2">{children}</div>
    </li>
  );
}

// Settings opens over the page that linked to it, so closing it returns here.
function PhonePairing() {
  const gt = useGT();
  return (
    <>
      <p className="text-sm text-foreground">
        <T>
          Create a link in Settings, then scan its QR code in the app under Connect locally instead.
        </T>
      </p>
      <p className="text-xs text-muted-foreground">
        {isElectron ? (
          <T>
            Network access must be on there so your phone can reach this computer. Turning it on
            restarts this app.
          </T>
        ) : (
          <T>
            Your phone must be able to reach this computer, so start the server with{" "}
            <code>--lan</code>.
          </T>
        )}
      </p>
      <Button
        variant="outline"
        size="xs"
        render={<Link to="/settings/access" hash="connections-environment" />}
      >
        {gt`Open Sharing & access`}
      </Button>
    </>
  );
}

function AgentRow({
  provider,
  state,
  action,
  compact = false,
}: {
  readonly provider: ServerProvider;
  readonly state: ReturnType<typeof welcomeAgentState>;
  readonly action?: ReactNode;
  // A row in the "Add more agents" grid: the button carries the state, so no detail line.
  readonly compact?: boolean;
}) {
  const messages = useMessages();
  const brokenMessage = isBrokenVersion(provider)
    ? (provider.compatibilityAdvisory?.message ?? null)
    : null;
  const detail =
    compact || state === "ready" || state === "checking"
      ? null
      : state === "attention"
        ? (provider.unavailableReason ??
          brokenMessage ??
          provider.message ??
          getProviderSummary(provider, messages).headline)
        : (brokenMessage ?? getProviderSummary(provider, messages).headline);
  return (
    <AgentRowLayout
      provider={provider}
      compact={compact}
      detail={detail}
      trailing={
        state === "ready" ? (
          <ReadyMark />
        ) : state === "checking" ? (
          <span className="text-xs text-muted-foreground">
            <T>Checking…</T>
          </span>
        ) : (
          action
        )
      }
    />
  );
}

const IMPORT_PERMISSION_MESSAGE = msg("This connection cannot import projects.");

// Creates the selected projects. Owns retry state so a
// second Start resumes instead of recreating projects.
function useProjectImport({
  scans,
  importSelection,
  onImportSelectionChange,
  isImporting,
  setIsImporting,
  holdPageRef,
  onDone,
}: {
  readonly scans: ReturnType<typeof useProjectScans>;
  readonly importSelection: WelcomeImportSelection | null;
  readonly onImportSelectionChange: (next: WelcomeImportSelection) => void;
  readonly isImporting: boolean;
  readonly setIsImporting: (value: boolean) => void;
  // Blocks leaving the page; onDone releases it before landing.
  readonly holdPageRef: { current: boolean };
  readonly onDone: (projectRef?: ScopedProjectRef, importWarning?: string) => Promise<boolean>;
}) {
  const writableEnvironments = useEnvironmentsWithScope(scans, AuthOrchestrationOperateScope);
  const gt = useGT();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const importWarningRef = useRef("");
  const importedProjectsRef = useRef(new Map<string, ScopedProjectRef>());
  const lastImportSelectionRef = useRef<ReadonlyArray<string>>([]);
  const projectAttemptsRef = useRef(
    new Map<string, { readonly projectId: ProjectId; readonly commandId: CommandId }>(),
  );
  const importGenerationRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bumps the import generation on mount and unmount so in-flight imports drop stale results
  useEffect(() => {
    importGenerationRef.current += 1;
    return () => {
      importGenerationRef.current += 1;
    };
  }, []);

  const { available: candidates, recent: recentActive } = partitionOnboardingProjects(
    scans.flatMap((scan) =>
      (scan.data?.candidates ?? []).map((candidate) => ({
        ...candidate,
        environmentId: scan.environmentId,
        key: onboardingProjectKey(scan.environmentId, candidate.path),
      })),
    ),
  );
  // Projects already in T3 Code stay in the list, unpicked. The scan can be 30 s old, so the live list decides.
  const projects = useProjects();
  const isNewProject = isNewOnboardingProject(projects);
  const isNew = (candidate: ImportCandidate) => isNewProject(candidate.environmentId, candidate);
  const recent = recentActive.filter(isNew);
  const recentKeys = new Set(recent.map((candidate) => candidate.key));
  const knownKeys = new Set(importSelection?.knownKeys);
  const pickedKeys = new Set(importSelection?.keys);
  const selected = importSelection?.optedOut
    ? []
    : candidates.filter((candidate) =>
        knownKeys.has(candidate.key)
          ? pickedKeys.has(candidate.key)
          : recentKeys.has(candidate.key),
      );
  const selectedKeys = new Set(selected.map((candidate) => candidate.key));
  const setSelectedKeys = (keys: ReadonlySet<string>, { optedOut = false } = {}) =>
    onImportSelectionChange({
      knownKeys: candidates.map((candidate) => candidate.key),
      keys: [...keys],
      optedOut,
    });

  const canWrite = scans.every((scan) => writableEnvironments.has(scan.environmentId));
  const canImport = selected.every((candidate) =>
    writableEnvironments.has(candidate.environmentId),
  );
  const visibleImportError = canWrite && canImport ? "" : IMPORT_PERMISSION_MESSAGE;

  const finishAfterImport = () => {
    const landingKey = lastImportSelectionRef.current.find((key) =>
      importedProjectsRef.current.has(key),
    );
    const projectRef =
      landingKey === undefined ? undefined : importedProjectsRef.current.get(landingKey);
    // Busy until setup is saved, so Start cannot run the import again meanwhile.
    setIsImporting(true);
    if (projectRef === undefined) {
      void onDone(undefined, importWarningRef.current).then((completed) => {
        if (!completed) setIsImporting(false);
      });
      return;
    }
    holdPageRef.current = true;
    const importGeneration = importGenerationRef.current;
    // waitForProject gives up after its timeout, so a project that never reaches the client
    // still finishes setup, just without landing in it.
    void waitForProject(projectRef)
      .then(
        () => projectRef,
        () => undefined,
      )
      .then(async (landing) => {
        if (importGeneration !== importGenerationRef.current) {
          holdPageRef.current = false;
          return;
        }
        const completed = await onDone(landing, importWarningRef.current);
        if (!completed) setIsImporting(false);
      });
  };

  const runImport = async (selection: typeof candidates) => {
    if (isImporting) return;
    const hasAccess = () =>
      selection.every((candidate) =>
        readEnvironmentScope(candidate.environmentId, AuthOrchestrationOperateScope),
      );
    // The permission message shows from the session's scopes.
    const stopForDeniedAccess = () => setIsImporting(false);
    if (!hasAccess()) {
      stopForDeniedAccess();
      return;
    }
    setIsImporting(true);
    importWarningRef.current = "";
    lastImportSelectionRef.current = selection.map((candidate) => candidate.key);
    const importGeneration = importGenerationRef.current;
    const importedProjects = importedProjectsRef.current;
    const projectAttempts = projectAttemptsRef.current;
    let importedProjectsCount =
      importedProjects.size > 0
        ? selection.filter((candidate) => importedProjects.has(candidate.key)).length
        : 0;
    const refreshEnvironments = new Set<EnvironmentId>();
    // Resolves false when the run stopped early: a newer run, an unmount, or lost access.
    const importEach = async () => {
      for (const candidate of selection) {
        const { environmentId } = candidate;
        if (importGeneration !== importGenerationRef.current) return false;
        if (!hasAccess()) {
          stopForDeniedAccess();
          return false;
        }
        if (importedProjects.has(candidate.key)) continue;
        let projectId = resolveOnboardingProjectId(readProjects(), environmentId, candidate);
        if (projectId === null) {
          let attempt = projectAttempts.get(candidate.key);
          if (attempt === undefined) {
            const nextProjectId = newProjectId();
            attempt = {
              projectId: nextProjectId,
              commandId: CommandId.make(`onboarding:project:create:${nextProjectId}`),
            };
            projectAttempts.set(candidate.key, attempt);
          }
          projectId = attempt.projectId;
          const result = await createProject({
            environmentId,
            input: {
              projectId,
              commandId: attempt.commandId,
              title: candidate.title,
              workspaceRoot: candidate.path,
              createWorkspaceRootIfMissing: false,
              defaultModelSelection: null,
            },
          });
          if (importGeneration !== importGenerationRef.current) return false;
          if (result._tag !== "Success") {
            if (!isAtomCommandInterrupted(result)) {
              projectAttempts.delete(candidate.key);
              refreshEnvironments.add(environmentId);
            }
            continue;
          }
        }

        importedProjectsCount += 1;
        importedProjects.set(candidate.key, scopeProjectRef(environmentId, projectId));
      }
      return true;
    };
    holdPageRef.current = true;
    const completed = await importEach().finally(() => {
      holdPageRef.current = false;
    });
    if (!completed) return;
    for (const scan of scans) {
      if (refreshEnvironments.has(scan.environmentId)) scan.refresh();
    }
    setIsImporting(false);
    const failedCount = selection.length - importedProjectsCount;
    if (failedCount > 0) {
      importWarningRef.current = gt`${plural(
        { count: failedCount },
        {
          one: part`${{ count: failedCount }} project could not be imported.`,
          other: part`${{ count: failedCount }} projects could not be imported.`,
        },
      )}`;
    }
    finishAfterImport();
  };

  return {
    canWrite,
    candidates,
    isNew,
    recent,
    selected,
    selectedKeys,
    setSelectedKeys,
    visibleImportError,
    runImport,
    finishAfterImport,
  };
}

type ImportCandidate = AgentSessionProjectCandidate & {
  readonly environmentId: EnvironmentId;
  readonly key: string;
};

function ImportCandidateList({
  candidates,
  selectedKeys,
  onSelectionChange,
}: {
  readonly candidates: ReadonlyArray<ImportCandidate>;
  readonly selectedKeys: ReadonlySet<string>;
  readonly onSelectionChange: (next: ReadonlySet<string>) => void;
}) {
  const otherLabelId = useId();
  const { repositories, other } = groupOnboardingProjects(candidates);
  const setKeys = (keys: ReadonlyArray<string>, checked: boolean) => {
    const next = new Set(selectedKeys);
    for (const key of keys) {
      if (checked) next.add(key);
      else next.delete(key);
    }
    onSelectionChange(next);
  };
  const otherSelected = other.filter((candidate) => selectedKeys.has(candidate.key)).length;
  const gt = useGT();

  return (
    <>
      {repositories.map((group) => (
        <ImportRepositoryGroup
          key={group.key}
          group={group}
          selectedKeys={selectedKeys}
          onToggle={setKeys}
        />
      ))}
      {other.length > 0 ? (
        <Collapsible>
          <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40">
            <Checkbox
              aria-labelledby={otherLabelId}
              checked={otherSelected === other.length}
              indeterminate={otherSelected > 0 && otherSelected < other.length}
              onCheckedChange={(checked) =>
                setKeys(
                  other.map((candidate) => candidate.key),
                  checked === true,
                )
              }
            />
            <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-1.5 text-left">
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90" />
              <span id={otherLabelId} className="truncate text-sm text-muted-foreground">
                <T>Other folders</T>
              </span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                {gt`${plural(
                  { count: other.length },
                  {
                    one: part`${{ count: other.length }} folder`,
                    other: part`${{ count: other.length }} folders`,
                  },
                )}`}
              </span>
            </CollapsibleTrigger>
          </div>
          <CollapsiblePanel>
            {other.map((candidate) => (
              <ImportCandidateRow
                key={candidate.key}
                candidate={candidate}
                path={candidate.path}
                nested
                checked={selectedKeys.has(candidate.key)}
                onCheckedChange={(checked) => setKeys([candidate.key], checked)}
              />
            ))}
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </>
  );
}

function ImportRepositoryGroup({
  group,
  selectedKeys,
  onToggle,
}: {
  readonly group: OnboardingProjectGroup<ImportCandidate>;
  readonly selectedKeys: ReadonlySet<string>;
  readonly onToggle: (keys: ReadonlyArray<string>, checked: boolean) => void;
}) {
  const keys = group.candidates.map((candidate) => candidate.key);
  const selectedCount = keys.filter((key) => selectedKeys.has(key)).length;
  const single = group.candidates.length === 1;
  const only = group.candidates[0];
  if (single && only !== undefined) {
    return (
      <ImportCandidateRow
        candidate={only}
        label={group.label}
        path={only.path}
        checked={selectedKeys.has(only.key)}
        onCheckedChange={(checked) => onToggle([only.key], checked)}
      />
    );
  }
  return (
    <Collapsible defaultOpen>
      <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40">
        <Checkbox
          aria-label={group.label}
          checked={selectedCount === keys.length}
          indeterminate={selectedCount > 0 && selectedCount < keys.length}
          onCheckedChange={(checked) => onToggle(keys, checked === true)}
        />
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-1.5 text-left">
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90" />
          <span className="truncate text-sm font-medium">{group.label}</span>
          <ImportRowMeta
            sources={[...new Set(group.candidates.flatMap((c) => c.sources))]}
            threadCount={group.threadCount}
            lastActiveAt={group.lastActiveAt}
          />
        </CollapsibleTrigger>
      </div>
      <CollapsiblePanel>
        {group.candidates.map((candidate) => (
          <ImportCandidateRow
            key={candidate.key}
            candidate={candidate}
            path={candidate.path}
            nested
            checked={selectedKeys.has(candidate.key)}
            onCheckedChange={(checked) => onToggle([candidate.key], checked)}
          />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function ProjectPathText({
  path,
  className,
}: {
  readonly path: string;
  readonly className?: string;
}) {
  const { name, parent } = splitOnboardingProjectPath(path);
  return (
    <span className={cn("flex min-w-0 items-baseline font-mono", className)}>
      {parent.length > 0 ? <span className="truncate">{parent}</span> : null}
      <span className="max-w-full shrink-0 truncate">{name}</span>
    </span>
  );
}

function ImportCandidateRow({
  candidate,
  label,
  path,
  nested = false,
  checked,
  onCheckedChange,
}: {
  readonly candidate: ImportCandidate;
  readonly label?: string;
  readonly path?: string;
  readonly nested?: boolean;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40 has-disabled:cursor-default",
        nested && "pl-8",
      )}
    >
      <Checkbox checked={checked} onCheckedChange={(value) => onCheckedChange(value === true)} />
      <SharedTooltipTrigger
        render={<span className="flex min-w-0 flex-1 items-baseline gap-2 truncate" />}
        label={candidate.path}
        variant="path"
      >
        {label !== undefined ? <span className="truncate text-sm font-medium">{label}</span> : null}
        {path !== undefined ? (
          <ProjectPathText
            path={path}
            className={label === undefined ? "text-xs" : "text-2xs text-muted-foreground"}
          />
        ) : null}
      </SharedTooltipTrigger>
      <ImportRowMeta
        sources={nested ? null : candidate.sources}
        threadCount={candidate.threadCount}
        lastActiveAt={candidate.lastActiveAt}
      />
    </label>
  );
}

const IMPORT_SOURCE_NAMES: Record<AgentSessionSource, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};
// The scan reads only agents that are turned on, so name only those.
function useImportSourcesLabel(environmentId: EnvironmentId) {
  const providers = useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId));
  const sources = AgentSessionSource.literals.filter((source) =>
    providers?.some((provider) => provider.enabled && provider.driver === source),
  );
  return {
    count: sources.length,
    label: new Intl.ListFormat(useLocale(), { type: "conjunction" }).format(
      sources.map((source) => IMPORT_SOURCE_NAMES[source]),
    ),
  };
}

function ImportRowMeta({
  sources,
  threadCount,
  lastActiveAt,
}: {
  readonly sources: ReadonlyArray<AgentSessionSource> | null;
  readonly threadCount: number;
  readonly lastActiveAt: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const relative =
    lastActiveAt === null ? null : formatRelativeTime(lastActiveAt, undefined, messages);
  const age =
    relative === null
      ? ""
      : relative.suffix === null
        ? gt({ context: "relative time" })`now`
        : relative.value;
  return (
    <span className="ml-auto grid shrink-0 grid-cols-[1rem_1rem_1rem_2.5rem_2.25rem] items-center gap-x-1 text-xs text-muted-foreground tabular-nums">
      {AgentSessionSource.literals.map((source) => (
        <span key={source} className="flex size-4 items-center justify-center">
          {sources?.includes(source) ? (
            <span role="img" aria-label={IMPORT_SOURCE_NAMES[source]}>
              <ProviderInstanceIcon
                driverKind={ProviderDriverKind.make(source)}
                displayName={IMPORT_SOURCE_NAMES[source]}
                iconClassName="size-3"
              />
            </span>
          ) : null}
        </span>
      ))}
      <span className="text-right">{threadCount}</span>
      <span className="text-right whitespace-nowrap">{age}</span>
    </span>
  );
}

/** The desktop app links `t3` on a fresh install; this puts its folder on PATH when it is not. */
function CliPathSetup() {
  const { state, busy, run } = useDesktopCliCommand();
  const setup = state?.pathSetup;
  if (!setup) return null;
  return (
    <div className="flex min-h-10 items-center gap-3">
      <RowIcon>
        <TerminalIcon className="size-4" />
      </RowIcon>
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
        {setup.added ? (
          <T>
            Added to <Var>{setup.file}</Var>. Open a new terminal to use{" "}
            <code className="font-mono">t3</code>.
          </T>
        ) : (
          <T>
            Use <code className="font-mono">t3</code> from any terminal. Adds one line to{" "}
            <Var>{setup.file}</Var>.
          </T>
        )}
      </p>
      {setup.added ? null : (
        <Button size="xs" variant="outline" disabled={busy} onClick={() => run("addToPath")}>
          <T>Add to PATH</T>
        </Button>
      )}
    </div>
  );
}
