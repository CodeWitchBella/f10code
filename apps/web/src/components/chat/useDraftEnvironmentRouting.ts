import { useMessages, msg, useGT } from "gt-react";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { VcsListRefsInput } from "@t3tools/contracts/git";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  checkoutPullRequestUrlToLink,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { currentClientMetadata } from "../../connection/platform";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftSessionState } from "../../composerDraftStore";
import { environmentsReadingEveryThread, loadBalancingSendWarning } from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { readInitialBranchRefs } from "../../state/queries";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  readonly loadBalancingSettings: {
    readonly loadBalancingWeights: Readonly<Record<string, number>>;
  };
  readonly referencedThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly activeProviderInstanceId: ProviderInstanceId | null;
  readonly selectedProvider: ProviderDriverKind;
  readonly composerHasAttachments: boolean;
  readonly activeProjectKey: string | null;
  readonly activeProjectIsScratch: boolean;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly sendInFlightRef: { readonly current: boolean };
}

// Multiple-model selections are kept per route, so a draft moving machine takes them along.
export function carryFanoutSelections(
  draft: Pick<DraftSessionState, "environmentId" | "threadId">,
  environmentId: EnvironmentId,
) {
  if (draft.environmentId === environmentId) return;
  const selectionsOn = (id: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, draft.threadId)));
  appAtomRegistry.set(
    selectionsOn(environmentId),
    appAtomRegistry.get(selectionsOn(draft.environmentId)),
  );
}

// A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
function readDestinationWorkspace(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return retargetDraftWorkspace(draft, projectRef, AbortSignal.timeout(5_000));
}

/**
 * A new branch starts from each machine's own default branch until the user chooses a base. Any
 * other branch is what the thread is about, so nothing replaces it, and an automatic move goes only
 * where a VM gets it.
 */
function followsDefaultBranch(draft: DraftSessionState) {
  return draft.branch === null || (draft.envMode === "worktree" && draft.branchIsDefault === true);
}

/** Whether a VM on another machine gets the draft's branch; `hasBranch` asks that machine. */
async function branchAllowsMove(
  draft: DraftSessionState,
  hasBranch: (branch: string) => Promise<boolean>,
) {
  if (draft.branch === null || followsDefaultBranch(draft)) return true;
  // A pull request is prepared on one machine.
  if (checkoutPullRequestUrlToLink(draft) !== null) return false;
  return hasBranch(draft.branch);
}

function changesProject(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return (
    draft.environmentId !== projectRef.environmentId || draft.projectId !== projectRef.projectId
  );
}

/**
 * Which machine an unsent draft runs on: automatic load balancing across the
 * project's machines, or a manual switch, which may first open a scratch
 * project on the target machine. A triage draft takes its session along: the
 * target machine prepares one, and the playbook link follows.
 */
export function useDraftEnvironmentRouting(input: DraftEnvironmentRoutingInput) {
  const m = useMessages();
  const gt = useGT();
  const {
    draftId,
    draftThread,
    envLocked,
    automaticEnvironment,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  } = input;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  const prepareTriage = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const allProjects = useProjects();
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const balancedId = draftThread?.loadBalancedEnvironmentId;
  const needsLoadBalancing =
    automaticEnvironment &&
    (!balancedId ||
      (!composerHasAttachments &&
        !draftThread?.promotedTo &&
        environmentById.get(balancedId)?.connection.phase !== "connected"));
  const eligibleEnvironmentIds = automaticEnvironment
    ? logicalProjectEnvironments
        .filter((candidate) => {
          const environment = environmentById.get(candidate.environmentId);
          return (
            environment?.connection.phase === "connected" &&
            (loadBalancingSettings.loadBalancingWeights[candidate.environmentId] ?? 50) > 0 &&
            providersByEnvironment
              .get(candidate.environmentId)
              ?.some(
                (provider) =>
                  (activeProviderInstanceId === null ||
                    provider.instanceId === activeProviderInstanceId) &&
                  provider.driver === selectedProvider &&
                  (environment.serverConfig?.settings
                    ? resolveReportedProviderEnabled(
                        environment.serverConfig.settings,
                        candidate.projectId,
                        provider,
                      )
                    : provider.enabled) &&
                  provider.installed &&
                  provider.status !== "error" &&
                  provider.auth.status !== "unauthenticated" &&
                  provider.availability !== "unavailable",
              )
          );
        })
        .toSorted((a, b) => {
          if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
          return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
        })
        .map((candidate) => candidate.environmentId)
    : [];
  const draftEnvironmentId = automaticEnvironment ? (draftThread?.environmentId ?? null) : null;
  const linkedEnvironments = useLinkedEnvironments(draftEnvironmentId);
  const loadBalancingCandidates = environmentsReadingEveryThread({
    threadContexts: referencedThreadContexts,
    candidateEnvironmentIds: eligibleEnvironmentIds,
    draftEnvironmentId,
    linkedEnvironments,
  });
  const loadBalancing = useLoadBalancedEnvironment(
    needsLoadBalancing ? loadBalancingCandidates : [],
    loadBalancingSettings.loadBalancingWeights,
  );
  const mountedRoutingScope = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates send preparation when the draft or project scope closes
  useLayoutEffect(() => {
    mountedRoutingScope.current = { draftId, activeProjectKey };
    return () => {
      mountedRoutingScope.current = null;
    };
  }, [draftId, activeProjectKey]);
  const readRouting = useStableCallback(() => ({ input, loadBalancingCandidates }));
  const listBranches = async (
    projectRef: ScopedProjectRef,
    input: Pick<VcsListRefsInput, "query" | "cursor" | "fetch" | "limit">,
    signal: AbortSignal,
  ) => {
    const cwd = readProject(projectRef)?.workspaceRoot;
    if (!cwd) return null;
    const listed = await readRefs(
      { environmentId: projectRef.environmentId, input: { cwd, refKind: "vm", ...input } },
      { signal },
    );
    return listed._tag === "Success" ? listed.value : null;
  };
  /** Whether a VM on that machine gets the branch. False also when the machine can't tell. */
  const hasBranch = async (projectRef: ScopedProjectRef, branch: string) => {
    for (const fetch of [false, true]) {
      // The server answers from the last fetch at once, but waits up to 20 s for a new one.
      const signal = AbortSignal.timeout(fetch ? 25_000 : 5_000);
      let cursor: number | undefined;
      do {
        const listed = await listBranches(
          projectRef,
          { query: branch.slice(0, 256), cursor, fetch: fetch && cursor === undefined },
          signal,
        );
        if (listed?.refs.some((ref) => ref.name === branch)) return true;
        cursor = listed?.nextCursor ?? undefined;
      } while (cursor !== undefined);
    }
    return false;
  };
  const hasBranchStable = useStableCallback(hasBranch);
  const readDefaultBranch = async (projectRef: ScopedProjectRef) => {
    for (const fetch of [false, true]) {
      const signal = AbortSignal.timeout(fetch ? 25_000 : 5_000);
      const listed = await listBranches(projectRef, { limit: 1, fetch }, signal);
      const branch = listed && resolveDefaultWorktreeBaseBranch(listed.refs);
      if (branch) return branch;
    }
    return null;
  };
  const readDefaultBranchStable = useStableCallback(readDefaultBranch);
  const refreshBeforeSend = (isGitRepo = true) => {
    if (!draftId || !draftThread || draftThread.promotedTo) return null;
    const originalDraft = getDraftSession(draftId);
    const scope = mountedRoutingScope.current;
    if (!originalDraft || originalDraft.promotedTo || !scope) return null;
    const shouldBalance =
      automaticEnvironment &&
      !originalDraft.vmAccess &&
      originalDraft.loadBalancedEnvironmentId != null &&
      !composerHasAttachments;
    if (
      !shouldBalance &&
      (!isGitRepo ||
        activeProjectIsScratch ||
        // An existing branch is the user's to choose, and the send refuses without one.
        originalDraft.envMode !== "worktree" ||
        originalDraft.worktreePath !== null ||
        originalDraft.branch !== null)
    )
      return null;
    const composerDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
    const readCurrentRouting = () => {
      const current = readRouting();
      const latestDraft = getDraftSession(draftId);
      const draftMatches =
        latestDraft === originalDraft ||
        // The picker may fill an empty base while any of the routing reads are pending.
        // A local pick also switches to manual. Accept that only when staying on this machine.
        (originalDraft.branch === null &&
          latestDraft?.branch != null &&
          shallow(latestDraft, {
            ...originalDraft,
            branch: latestDraft.branch,
            ...(latestDraft.branchIsDefault ? { branchIsDefault: true } : {}),
            ...(latestDraft.workspaceExplicit ? { workspaceExplicit: true } : {}),
            environmentSelection:
              !shouldBalance && latestDraft.environmentSelection === "manual"
                ? "manual"
                : (originalDraft.environmentSelection ?? "auto"),
            // A fresh draft lacks this key; any store update writes it as null.
            loadBalancedEnvironmentId: originalDraft.loadBalancedEnvironmentId ?? null,
          }));
      return mountedRoutingScope.current === scope &&
        current.input.draftId === draftId &&
        current.input.activeProjectKey === activeProjectKey &&
        current.input.selectedProvider === selectedProvider &&
        current.input.activeProviderInstanceId === activeProviderInstanceId &&
        draftMatches &&
        (!shouldBalance ||
          (current.input.automaticEnvironment &&
            !current.input.composerHasAttachments &&
            current.input.loadBalancingSettings.loadBalancingWeights ===
              loadBalancingSettings.loadBalancingWeights &&
            current.loadBalancingCandidates.join("\n") === loadBalancingCandidates.join("\n") &&
            useComposerDraftStore.getState().getComposerDraft(draftId) === composerDraft))
        ? current
        : null;
    };
    // A first send can beat the branch picker even when the machine is already chosen.
    if (!shouldBalance) {
      const { environmentId, projectId } = originalDraft;
      const cwd = readProject(scopeProjectRef(environmentId, projectId))?.workspaceRoot;
      if (!cwd) return null;
      return readInitialBranchRefs(environmentId, cwd).then((refs): boolean | "changed" => {
        if (!readCurrentRouting()) return "changed";
        const branch = resolveDefaultWorktreeBaseBranch(refs);
        const currentBranch = getDraftSession(draftId)?.branch;
        // A failed or empty lookup cannot contradict a base the user has already picked.
        if (currentBranch != null)
          return branch === null || currentBranch === branch ? true : "changed";
        if (branch !== null) {
          flushSync(() =>
            setDraftThreadContext(draftId, {
              branch,
              branchIsDefault: true,
              environmentSelection: originalDraft.environmentSelection ?? "auto",
            }),
          );
        }
        return true;
      });
    }
    return loadBalancing.refreshSelection(loadBalancingCandidates).then(async (environmentId) => {
      const current = readCurrentRouting();
      if (!current) return "changed";
      const target = current.input.logicalProjectEnvironments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (!target?.projectId) {
        toastManager.add({
          type: "warning",
          ...loadBalancingSendWarning(
            {
              pending: false,
              threadContexts: referencedThreadContexts,
              candidateEnvironmentIds: loadBalancingCandidates,
              draftEnvironmentId,
              linkedEnvironments,
            },
            m,
          ),
        });
        return false;
      }
      const projectRef = scopeProjectRef(target.environmentId, target.projectId);
      const moved = changesProject(originalDraft, projectRef);
      const followsDefault = followsDefaultBranch(originalDraft);
      const [workspace, allowed, defaultBranch] = await Promise.all([
        moved ? readDestinationWorkspace(originalDraft, projectRef) : {},
        !moved || branchAllowsMove(originalDraft, (branch) => hasBranch(projectRef, branch)),
        originalDraft.envMode === "worktree" &&
        followsDefault &&
        (moved || (originalDraft.branch === null && isGitRepo))
          ? readDefaultBranch(projectRef)
          : null,
      ]);
      if (
        !readCurrentRouting()?.input.logicalProjectEnvironments.some(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.projectId === target.projectId,
        )
      )
        return "changed";
      // Sent from where it is, rather than without its branch or on another.
      if (!allowed || (moved && defaultBranch === null && originalDraft.branchIsDefault))
        return true;

      carryFanoutSelections(originalDraft, target.environmentId);
      // The send must read the target project's composer and provider context after retargeting.
      flushSync(() =>
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "auto",
          loadBalancedEnvironmentId: target.environmentId,
          // Nobody would see that the thread now works on the branch itself.
          ...("envMode" in workspace && workspace.envMode === "local" ? {} : workspace),
          ...(followsDefault && defaultBranch !== null
            ? { branch: defaultBranch, branchIsDefault: true }
            : { branch: originalDraft.branch, ...(moved ? { branchIsDefault: false } : {}) }),
        }),
      );
      return true;
    });
  };
  const environmentChangeScope = `${draftId ?? ""}:${activeProjectKey ?? ""}`;
  // The busy state belongs to the request that set it, so an older request settling late
  // (abandoned, or superseded by a newer switch) can never clear a newer one's.
  const [busyEnvironmentChange, setBusyEnvironmentChange] = useState<{
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const isEnvironmentChanging = busyEnvironmentChange?.scope === environmentChangeScope;

  // The move being checked, so that a rerun of the effect doesn't ask for it again.
  const confirmingMove = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the resolved load-balanced environment into the draft store once the async pick settles
  useEffect(() => {
    if (
      !needsLoadBalancing ||
      loadBalancing.pending ||
      !draftId ||
      isEnvironmentChanging ||
      sendInFlightRef.current
    )
      return;
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === loadBalancing.environmentId,
    );
    if (!target?.projectId) return;
    const draft = getDraftSession(draftId);
    // Moving would drop the access the user chose.
    if (!draft || draft.vmAccess) return;
    const projectRef = scopeProjectRef(target.environmentId, target.projectId);
    const moveDraft = (draft: DraftSessionState) => {
      const moved = changesProject(draft, projectRef);
      const followsDefault = followsDefaultBranch(draft);
      carryFanoutSelections(draft, target.environmentId);
      setDraftThreadContext(draftId, {
        projectRef,
        environmentSelection: "auto",
        loadBalancedEnvironmentId: target.environmentId,
        ...(draft.branch === null
          ? {}
          : { branch: draft.branch, ...(moved ? { branchIsDefault: followsDefault } : {}) }),
      });
      if (!moved) return;
      const current = { envMode: draft.envMode, startFromOrigin: draft.startFromOrigin };
      const workspace = readDestinationWorkspace(draft, projectRef);
      trackPendingWorkspaceDefault(
        draftId,
        projectRef,
        current,
        workspace.then((resolved) => ({ ...current, ...resolved })),
      );
      if (draft.branch === null || !followsDefault) return;
      void readDefaultBranchStable(projectRef).then((branch) => {
        const latest = getDraftSession(draftId);
        if (
          !latest?.branchIsDefault ||
          changesProject(latest, projectRef) ||
          latest.environmentSelection !== "auto" ||
          latest.branch === branch
        )
          return;
        // Without an answer, the picker's own refresh fills it in.
        setDraftThreadContext(draftId, {
          environmentSelection: "auto",
          branch,
          branchIsDefault: true,
        });
      });
    };
    if (!changesProject(draft, projectRef) || followsDefaultBranch(draft)) {
      moveDraft(draft);
      return;
    }
    const move = `${scopedThreadKey(scopeThreadRef(target.environmentId, draft.threadId))}\0${draft.branch}`;
    if (confirmingMove.current === move) return;
    confirmingMove.current = move;
    void branchAllowsMove(draft, (branch) => hasBranchStable(projectRef, branch)).then(
      (allowed) => {
        if (confirmingMove.current !== move) return;
        confirmingMove.current = null;
        const latest = getDraftSession(draftId);
        // Anything the user changed meanwhile runs this effect again, or needs no move.
        if (
          !latest ||
          sendInFlightRef.current ||
          latest.promotedTo ||
          latest.vmAccess ||
          latest.branch !== draft.branch ||
          latest.environmentSelection === "manual" ||
          latest.loadBalancedEnvironmentId !== draft.loadBalancedEnvironmentId ||
          changesProject(latest, scopeProjectRef(draft.environmentId, draft.projectId))
        )
          return;
        if (allowed) moveDraft(latest);
        else
          setDraftThreadContext(draftId, {
            environmentSelection: "auto",
            loadBalancedEnvironmentId: latest.environmentId,
          });
      },
    );
  }, [
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    isEnvironmentChanging,
    draftId,
    logicalProjectEnvironments,
    sendInFlightRef,
    getDraftSession,
    setDraftThreadContext,
    hasBranchStable,
    readDefaultBranchStable,
  ]);
  // A change in flight belongs to the draft and project it started on.
  const environmentChangeRef = useRef<{
    readonly controller: AbortController;
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const environmentChangeScopeRef = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the current change scope into a ref that async environment switches compare against
  useLayoutEffect(() => {
    environmentChangeScopeRef.current = environmentChangeScope;
  });
  // Leaving the scope, or unmounting, abandons a change still in flight.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons an in-flight environment change when the draft or project scope changes or unmounts
  useLayoutEffect(
    () => () => {
      if (environmentChangeRef.current?.scope === environmentChangeScope) {
        environmentChangeRef.current.controller.abort();
        environmentChangeRef.current = null;
      }
    },
    [environmentChangeScope],
  );
  const readPendingEnvironmentChange = () => {
    const pending = environmentChangeRef.current;
    return pending !== null && pending.scope === environmentChangeScopeRef.current ? pending : null;
  };
  const onAutoEnvironment = () => {
    if (envLocked || !draftId || sendInFlightRef.current || draftThread?.vmAccess) return;
    if (composerHasAttachments) {
      toastManager.add({
        type: "warning",
        id: "load-balancing-attachments",
        title: m(msg("Keep attachments on this machine")),
        description: m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      });
      return;
    }
    environmentChangeRef.current?.controller.abort();
    environmentChangeRef.current = null;
    setBusyEnvironmentChange(null);
    loadBalancing.refresh(
      logicalProjectEnvironments
        .filter(
          ({ environmentId }) =>
            environmentById.get(environmentId)?.connection.phase === "connected",
        )
        .map(({ environmentId }) => environmentId),
    );
    const draft = getDraftSession(draftId);
    setDraftThreadContext(draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
      branch: draft?.worktreePath === null ? draft.branch : null,
      worktreePath: null,
    });
  };
  const onAutoEnvironmentStable = useStableCallback(onAutoEnvironment);
  const autoEnvironmentLabel = automaticEnvironment
    ? !needsLoadBalancing
      ? gt`Auto balance`
      : loadBalancing.pending
        ? gt`Checking machines…`
        : loadBalancing.failed
          ? gt`Auto balance unavailable`
          : gt`Auto balance`
    : undefined;
  const autoEnvironmentDisabledReason = draftThread?.vmAccess
    ? gt`Off while this thread's VM access is changed`
    : undefined;

  const onEnvironmentChange = (nextEnvironmentId: EnvironmentId) => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) return;
    environmentChangeRef.current?.controller.abort();
    const request = {
      controller: new AbortController(),
      environmentId: target.environmentId,
      scope: environmentChangeScope,
    };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(null);
    const readSwitchingDraft = () => {
      const currentDraft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        pastedSecretReferenceFiles(getComposerDraft(draftId)?.prompt ?? "").length > 0 ||
        environmentChangeScopeRef.current !== request.scope ||
        sendInFlightRef.current ||
        !currentDraft ||
        currentDraft.promotedTo ||
        currentDraft.environmentId !== originalDraft.environmentId ||
        currentDraft.projectId !== originalDraft.projectId
      )
        return null;
      return currentDraft;
    };
    // `triagePrompt` is the prompt the target machine prepared for a triage draft.
    const retarget = async (
      project: (typeof allProjects)[number],
      triagePrompt?: string,
    ): Promise<void> => {
      const draft = readSwitchingDraft();
      if (!draft) return;
      const projectRef = scopeProjectRef(target.environmentId, project.id);
      // Use the catalog-backed list: an unpaired machine can still have a cached project snapshot.
      const findDestination = (projects: typeof allProjects) =>
        projects.find(
          (candidate) =>
            candidate.environmentId === projectRef.environmentId &&
            candidate.id === projectRef.projectId,
        );
      const workspaceRoot = findDestination(readProjects())?.workspaceRoot;
      const controller = new AbortController();
      const unsubscribe = subscribeProjects((projects) => {
        if (findDestination(projects)?.workspaceRoot !== workspaceRoot) controller.abort();
      });
      const workspaceRead =
        workspaceRoot === undefined
          ? Promise.resolve({})
          : retargetDraftWorkspace(
              draft,
              projectRef,
              AbortSignal.any([request.controller.signal, controller.signal]),
            );
      const [defaultWorkspace, defaultBranch] = await Promise.all([
        workspaceRead.finally(unsubscribe),
        draft.branch !== null && followsDefaultBranch(draft) && changesProject(draft, projectRef)
          ? readDefaultBranch(projectRef)
          : null,
      ]);
      const currentDraft = readSwitchingDraft();
      if (!currentDraft) return;
      const destination = findDestination(readProjects());
      if (!destination) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: m(msg("This project is no longer available.")),
          }),
        );
        return;
      }
      if (controller.signal.aborted || destination.workspaceRoot !== workspaceRoot) {
        return retarget(destination, triagePrompt);
      }
      const workspace: Partial<Pick<DraftSessionState, "envMode" | "startFromOrigin">> =
        currentDraft.workspaceExplicit || currentDraft.worktreePath !== null
          ? {}
          : defaultWorkspace;
      if (triagePrompt !== undefined) {
        // Read now, so text typed while the machine prepared the session is kept.
        const prompt = getComposerDraft(draftId)?.prompt ?? "";
        const nextPrompt = replaceTriagePlaybookLink(prompt, triagePrompt);
        if (nextPrompt !== prompt) setPrompt(draftId, nextPrompt);
      }
      const moved = changesProject(currentDraft, projectRef);
      // A chosen branch stays even where a VM wouldn't get it, which the draft then says.
      const keptBranch =
        !moved || currentDraft.worktreePath !== null
          ? {}
          : followsDefaultBranch(currentDraft)
            ? { branch: defaultBranch, branchIsDefault: true }
            : { branch: currentDraft.branch, branchIsDefault: false };
      carryFanoutSelections(currentDraft, target.environmentId);
      if (activeProjectIsScratch) {
        setLogicalProjectDraftThreadId(
          deriveLogicalProjectKeyFromSettings(destination, projectGroupingSettings),
          projectRef,
          draftId,
          {
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
            ...workspace,
            ...keptBranch,
          },
        );
      } else {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
          ...workspace,
          ...keptBranch,
        });
      }
      if (moved) seedDraftModelSelection(draftId, projectRef);
    };
    const finish = () => {
      if (environmentChangeRef.current === request) environmentChangeRef.current = null;
      setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
    };
    const knownProject = allProjects.find(
      (project) =>
        project.environmentId === target.environmentId && project.id === target.projectId,
    );
    // The playbook and context files exist only on the machine that prepared them.
    const followsTriage = isTriagePrompt(getComposerDraft(draftId)?.prompt ?? "");
    if (target.projectId !== null && !knownProject) {
      finish();
      return;
    }
    const prepareTriagePrompt = async () => {
      const prepared = await prepareTriage({
        environmentId: target.environmentId,
        input: { client: currentClientMetadata() },
      });
      if (prepared._tag === "Success") return prepared.value.prompt;
      if (!isAtomCommandInterrupted(prepared)) {
        const error = squashAtomCommandFailure(prepared);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          }),
        );
      }
      return null;
    };
    const switchMachine = async () => {
      const triagePrompt = followsTriage ? await prepareTriagePrompt() : undefined;
      if (triagePrompt === null) return;
      const project =
        knownProject ??
        (await openScratchProject(target.environmentId, m(msg("Could not switch machine"))));
      if (project) await retarget(project, triagePrompt);
    };
    setBusyEnvironmentChange(request);
    void switchMachine().finally(finish);
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);

  return {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    autoEnvironmentDisabledReason,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  };
}
