import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRefreshStatusResponse,
  VcsStatusResult,
  VcsStatusSubscriptionInput,
} from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  request,
  requestGuarded,
  subscribe,
  subscribeVcsBranch,
  refreshVcsBranch,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import {
  invalidateCachedVcsRefs,
  invalidateCachedVcsRefsIfChanged,
  vcsRefsCacheStateAtom,
  withVcsRefsPersistenceLock,
} from "./vcsRefInvalidation.ts";
import { refusedFolderLaunchesAtom } from "./refusedFolderLaunches.ts";
import * as VcsStatuses from "./vcsStatuses.ts";

// Share freshness across search and pagination keys, but keep it local to this registry.
const serverRefsRevisionAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
const refsRevisionKey = (environmentId: EnvironmentId, cwd: string) =>
  `${environmentId.length}:${environmentId}${cwd}`;

interface SeenRefs {
  readonly revision: number | undefined;
  readonly headSha: string | undefined;
  readonly refName: string | null;
}

// Outlives the status stream, which ends before the lists do: a commit made in between still counts.
const seenRefsAtom = Atom.family((_key: string) =>
  Atom.make<SeenRefs | null>(null).pipe(Atom.keepAlive),
);

// Counts the finished refreshes of a folder's status, also those that found nothing new.
const statusRefreshesAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));

type VcsRefsTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly cwd: string };
};

const OFFLINE_BRANCH_LIST_LIMIT = 100;
const VCS_REFS_IDLE_TTL_MS = 30_000;
const VCS_STATUS_IDLE_TTL_MS = 10_000;
const VCS_REFS_RETRY_SCHEDULE = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

function canUseVcsRefsCache(input: VcsListRefsInput): boolean {
  return (
    input.query === undefined &&
    input.cursor === undefined &&
    input.includeMatchingRemoteRefs === undefined &&
    (input.refKind === undefined || input.refKind === "vm") &&
    input.limit === OFFLINE_BRANCH_LIST_LIMIT
  );
}

/** Where a list is kept: a folder's own branches and those a VM can start on differ. */
const vcsRefsCacheCwd = (input: VcsListRefsInput) =>
  input.refKind === "vm" ? `${input.cwd}#vm` : input.cwd;

const commitVcsRefsRefresh = Effect.fn("CachedVcsRefsState.commitRefresh")(function* (
  registry: AtomRegistry.AtomRegistry,
  cache: Persistence.EnvironmentCacheStore["Service"],
  input: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly refs: VcsListRefsResult;
    readonly expectedRevision: number;
    readonly persist: boolean;
  },
) {
  return yield* withVcsRefsPersistenceLock(
    input.environmentId,
    Effect.gen(function* () {
      const stateAtom = vcsRefsCacheStateAtom({ environmentId: input.environmentId });
      const state = registry.get(stateAtom);
      if (state.revision !== input.expectedRevision) {
        return false;
      }
      let persistedCacheReadable = state.persistedCacheReadable;
      if (input.persist) {
        if (!persistedCacheReadable) {
          persistedCacheReadable = yield* cache.clearVcsRefs(input.environmentId).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not recover invalidated cached Git refs.").pipe(
                Effect.annotateLogs({
                  environmentId: input.environmentId,
                  cwd: input.cwd,
                  ...safeErrorLogAttributes(error),
                }),
                Effect.as(false),
              ),
            ),
          );
        }
        yield* cache.saveVcsRefs(input.environmentId, input.cwd, input.refs).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not persist cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId: input.environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
            ),
          ),
        );
        if (persistedCacheReadable !== state.persistedCacheReadable) {
          registry.update(stateAtom, (current) =>
            current.revision === input.expectedRevision
              ? { ...current, persistedCacheReadable }
              : current,
          );
        }
      }
      return true;
    }),
  );
});

/**
 * Filtered or paginated lists intentionally stay live-only: treating a
 * partial result as a complete offline list would make branch selection
 * misleading.
 */
export const makeCachedVcsRefsChanges = Effect.fn("CachedVcsRefsState.makeChanges")(function* (
  input: VcsListRefsInput,
  expectedRevision?: number,
  registry?: AtomRegistry.AtomRegistry,
  persistedCacheReadable = true,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const environmentId = supervisor.target.environmentId;
  const useCache = canUseVcsRefsCache(input);
  const cached =
    useCache && persistedCacheReadable
      ? yield* cache.loadVcsRefs(environmentId, vcsRefsCacheCwd(input)).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
              Effect.as(Option.none<VcsListRefsResult>()),
            ),
          ),
        )
      : Option.none<VcsListRefsResult>();
  const refresh = Effect.fn("CachedVcsRefsState.refresh")(function* () {
    const revisionAtom = serverRefsRevisionAtom(refsRevisionKey(environmentId, input.cwd));
    const bypassServerSnapshot =
      expectedRevision !== undefined &&
      registry !== undefined &&
      expectedRevision > registry.get(revisionAtom);
    const refs = yield* request(
      WS_METHODS.vcsListRefs,
      bypassServerSnapshot ? { ...input, refresh: true } : input,
    ).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
    const persist = cache.saveVcsRefs(environmentId, vcsRefsCacheCwd(input), refs).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist cached Git refs.").pipe(
          Effect.annotateLogs({
            environmentId,
            cwd: input.cwd,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
    if (expectedRevision === undefined || registry === undefined) {
      if (useCache) yield* persist;
      return Option.some(refs);
    }
    const committed = yield* commitVcsRefsRefresh(registry, cache, {
      environmentId,
      cwd: vcsRefsCacheCwd(input),
      refs,
      expectedRevision,
      persist: useCache,
    });
    if (committed && bypassServerSnapshot) registry.set(revisionAtom, expectedRevision);
    return committed ? Option.some(refs) : Option.none<VcsListRefsResult>();
  });

  const cachedRefs = Stream.fromEffect(Effect.succeed(cached)).pipe(
    Stream.filterMap((refs) =>
      Option.match(refs, {
        onNone: () => Result.failVoid,
        onSome: Result.succeed,
      }),
    ),
  );
  const refreshedRefs = SubscriptionRef.changes(supervisor.session).pipe(
    Stream.map(Option.getOrNull),
    Stream.changes,
    Stream.switchMap((session) =>
      session === null
        ? Stream.empty
        : Stream.fromEffect(
            refresh().pipe(
              // Session removal can precede switchMap cancelling this refresh.
              Effect.catchTags({ EnvironmentRpcUnavailableError: () => Effect.never }),
              Effect.tapError((error) =>
                Effect.logWarning("Could not refresh Git refs.").pipe(
                  Effect.annotateLogs({
                    environmentId,
                    cwd: input.cwd,
                    ...safeErrorLogAttributes(error),
                  }),
                ),
              ),
            ),
          ).pipe(
            Stream.retry(VCS_REFS_RETRY_SCHEDULE),
            Stream.filterMap((refs) =>
              Option.match(refs, {
                onNone: () => Result.failVoid,
                onSome: Result.succeed,
              }),
            ),
          ),
    ),
  );

  return Stream.concat(cachedRefs, refreshedRefs);
});

function cachedVcsRefsChanges(
  environmentId: EnvironmentId,
  input: VcsListRefsInput,
  expectedRevision: number,
  persistedCacheReadable: boolean,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* makeCachedVcsRefsChanges(
          input,
          expectedRevision,
          registry,
          persistedCacheReadable,
        );
      }),
    ),
  );
}

// A background fetch, or a commit or checkout made outside the app, moves refs without any client
// command, so lists already open reload on it.
const reloadRefsWhenTheyMove =
  (environmentId: EnvironmentId, cwd: string) =>
  <E, R>(statuses: Stream.Stream<VcsStatusResult, E, R>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        const seenAtom = seenRefsAtom(refsRevisionKey(environmentId, cwd));
        return statuses.pipe(
          Stream.tap((status) =>
            // Uninterruptible: a move noted as seen must reach the lists even if its reader leaves.
            Effect.uninterruptible(
              Effect.suspend(() => {
                const previous = registry.get(seenAtom);
                const seen = {
                  revision: status.refsRevision ?? previous?.revision,
                  headSha: status.headSha ?? previous?.headSha,
                  refName: status.refName,
                };
                registry.set(seenAtom, seen);
                // A status cached before any poll has no revision, so the first one can follow a fetch.
                return previous !== null &&
                  (seen.revision !== previous.revision ||
                    seen.headSha !== previous.headSha ||
                    seen.refName !== previous.refName)
                  ? invalidateCachedVcsRefs(registry, { environmentId, cwd })
                  : Effect.void;
              }),
            ),
          ),
        );
      }),
    );

export interface VmBranchState {
  /** The remote itself said that it doesn't have the branch. */
  readonly missing: boolean;
  /** Commits only on the user's own branch of that name. */
  readonly unpushedCommits: number;
  /** The project folder has the branch checked out, with changed or untracked files. */
  readonly uncommittedChanges: boolean;
}

export function createVcsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry | Persistence.EnvironmentCacheStore | VcsStatuses.VcsStatuses | R,
    E
  >,
  options: {
    /** Changes when the user returns to the app, for clients that then refresh no Git status. */
    readonly returnsAtom?: Atom.Atom<number>;
  } = {},
) {
  /**
   * One flat family on purpose: families hold entries via WeakRef, so a nested
   * per-environment family can be collected between lookups, dropping every
   * cached page atom and collapsing paginated ref lists mid-scroll.
   */
  const listRefsFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, VcsListRefsInput];
    return runtime
      .atom((get) => {
        const state = get(vcsRefsCacheStateAtom({ environmentId }));
        return cachedVcsRefsChanges(
          environmentId,
          input,
          state.revision,
          state.persistedCacheReadable,
        );
      })
      .pipe(
        Atom.setIdleTTL(VCS_REFS_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:vcs:list-refs:${key}`),
      );
  });
  const listRefs = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: VcsListRefsInput;
  }) => listRefsFamily(JSON.stringify([target.environmentId, target.input]));
  const vmBranchState = Atom.family((key: string) => {
    const [environmentId, cwd, branch] = JSON.parse(key) as [EnvironmentId, string, string];
    const input = { cwd, query: branch, refKind: "vm" as const, limit: 1 };
    // With the remote, since a push made outside the app shows only through the server's poll of it.
    const folderStatus = statusReader(JSON.stringify([{ environmentId, cwd }]));
    const refsState = vcsRefsCacheStateAtom({ environmentId });
    const loadedRevision = serverRefsRevisionAtom(refsRevisionKey(environmentId, cwd));
    return Atom.make((get): VmBranchState | null => {
      const status = AsyncResult.getOrElse(get(folderStatus), () => null);
      const uncommittedChanges = status?.refName === branch && status.hasWorkingTreeChanges;
      const read = (fetch: boolean) => {
        const target = { environmentId, input: fetch ? { ...input, fetch } : input };
        return AsyncResult.getOrElse(get(listRefs(target)), () => null);
      };
      const stateOf = (listed: VcsListRefsResult): VmBranchState | null => {
        const ref = listed.refs.find(({ name }) => name === branch);
        if (ref !== undefined) {
          return { missing: false, unpushedCommits: ref.unpushedCommits ?? 0, uncommittedChanges };
        }
        return listed.queryMissing === true
          ? { missing: true, unpushedCommits: 0, uncommittedChanges }
          : null;
      };
      const listed = read(false);
      // A commit ends the uncommitted changes before the list that counts it has reloaded.
      const reloading = get(refsState).revision > get(loadedRevision);
      const shown = Option.getOrNull(get.self<VmBranchState | null>());
      if (reloading && shown !== null) return shown;
      if (listed === null) return null;
      // Only a fetch tells a branch pushed since the last one from one that isn't there.
      const known = stateOf(listed);
      if (known !== null) return known;
      const fetched = read(true);
      return fetched === null ? null : stateOf(fetched);
    }).pipe(Atom.withLabel(`environment-data:vcs:vm-branch-state:${key}`));
  });
  const vmLocalChanges = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    const folderStatus = statusReader(JSON.stringify([{ environmentId, cwd }]));
    const refusedLaunches = refusedFolderLaunchesAtom(environmentId);
    const read = runtime.atom((get) => {
      // Asked again whenever the folder's files or the repository's branches change. The status
      // shows a new folder as one entry, whatever is in it, so also when it may have missed one.
      get(folderStatus);
      get(vcsRefsCacheStateAtom({ environmentId }));
      get(statusRefreshesAtom(refsRevisionKey(environmentId, cwd)));
      if (options.returnsAtom !== undefined) get(options.returnsAtom);
      const refusals = get(refusedLaunches);
      return followStreamInEnvironment(
        environmentId,
        Stream.fromEffect(request(WS_METHODS.vcsVmLocalChanges, { cwd })),
      ).pipe(Stream.map((state) => ({ state, refusals })));
    });
    return Atom.make((get) => {
      const answer = AsyncResult.getOrElse(get(read), () => null);
      // Unknown until the next answer: sent again, the refused state would only be refused again.
      return answer?.refusals === get(refusedLaunches) ? answer.state : null;
    }).pipe(Atom.withLabel(`environment-data:vcs:vm-local-changes:${key}`));
  });
  // One shared stream per checkout, so a reader in another mode shows its last status at once.
  const checkoutStatus = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    return runtime
      .atom(
        Stream.unwrap(
          Effect.map(VcsStatuses.VcsStatuses, (statuses) =>
            statuses
              .checkout({ environmentId, cwd })
              .pipe(reloadRefsWhenTheyMove(environmentId, cwd)),
          ),
        ),
      )
      .pipe(
        // Keeps the shown status for a remount; the service keeps the subscription as long again.
        Atom.setIdleTTL(VCS_STATUS_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:vcs:status:${key}`),
      );
  });
  // No idle TTL: a reader's mode leaves the subscription as soon as it unmounts.
  const statusPresence = Atom.family((presenceKey: string) => {
    const [target] = JSON.parse(presenceKey) as [VcsStatuses.VcsStatusTarget];
    return runtime
      .atom(Effect.flatMap(VcsStatuses.VcsStatuses, (statuses) => statuses.retain(target)))
      .pipe(Atom.withLabel(`environment-data:vcs:status-presence:${presenceKey}`));
  });
  const statusReader = Atom.family((presenceKey: string) => {
    const [{ environmentId, cwd }] = JSON.parse(presenceKey) as [VcsStatuses.VcsStatusTarget];
    const stream = checkoutStatus(JSON.stringify([environmentId, cwd]));
    return Atom.transform(
      stream,
      (get) => {
        get(statusPresence(presenceKey));
        return get(stream);
      },
      { initialValueTarget: stream },
    ).pipe(Atom.withLabel(`environment-data:vcs:status-reader:${presenceKey}`));
  });
  const invalidateRefs = (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
    invalidateCachedVcsRefs(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });

  const refreshStatusChangedRefs = {
    onStart: (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
      registry.get(vcsRefsCacheStateAtom(target)).revision,
    onSuccess: (
      target: VcsRefsTarget,
      registry: AtomRegistry.AtomRegistry,
      result: VcsRefreshStatusResponse,
      startedAtRevision: number | undefined,
    ) =>
      invalidateCachedVcsRefsIfChanged(
        registry,
        { environmentId: target.environmentId, cwd: target.input.cwd },
        result.refsDigest,
        startedAtRevision,
      ),
  };
  // A failed remote refresh may have fetched refs before failing; a local-only read cannot.
  const refreshStatusInvalidation = {
    ...refreshStatusChangedRefs,
    onSettled: (
      target: VcsRefsTarget,
      registry: AtomRegistry.AtomRegistry,
      exit: Exit.Exit<VcsRefreshStatusResponse, unknown>,
    ) =>
      Effect.suspend(() => {
        const key = refsRevisionKey(target.environmentId, target.input.cwd);
        registry.update(statusRefreshesAtom(key), (count) => count + 1);
        return Exit.isSuccess(exit) ? Effect.void : invalidateRefs(target, registry);
      }),
  };

  return {
    listRefs,
    /** Whether the VM of a new thread would get a branch, null until that is known. */
    vmBranchState: (target: {
      readonly environmentId: EnvironmentId;
      readonly cwd: string;
      readonly branch: string;
    }) => vmBranchState(JSON.stringify([target.environmentId, target.cwd, target.branch])),
    /** What of the project folder a new VM thread could bring; null until the server has answered. */
    vmLocalChanges: (target: { readonly environmentId: EnvironmentId; readonly cwd: string }) =>
      vmLocalChanges(JSON.stringify([target.environmentId, target.cwd])),
    // For a queued launch that was refused: nothing on screen follows its project folder.
    readVmLocalChanges: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:read-vm-local-changes",
      tag: WS_METHODS.vcsVmLocalChanges,
    }),
    // An uncached read for decisions that must match the repository now, not
    // the persisted list a picker renders from.
    readRefs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:read-refs",
      tag: WS_METHODS.vcsListRefs,
    }),
    // Asks the remote for its branches, so a list already open shows what changed there.
    refreshVmBranches: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-vm-branches",
      tag: WS_METHODS.vcsListRefs,
      execute: ({ cwd }: { readonly cwd: string }) =>
        request(WS_METHODS.vcsListRefs, { cwd, refKind: "vm", fetch: true, limit: 1 }),
      onSuccess: invalidateRefs,
    }),
    branch: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:branch",
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsBranch>) =>
        subscribeVcsBranch(input),
    }),
    refreshBranch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-branch",
      tag: WS_METHODS.vcsRefreshBranch,
      execute: refreshVcsBranch,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
    }),
    status: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: VcsStatusSubscriptionInput;
    }) => {
      const includeRemote = target.input.includeRemote !== false;
      const includeFiles = target.input.omitWorkingTreeFiles === false;
      const reader: VcsStatuses.VcsStatusTarget = {
        environmentId: target.environmentId,
        cwd: target.input.cwd,
        ...(includeRemote ? {} : { includeRemote: false }),
        ...(includeFiles ? { omitWorkingTreeFiles: false } : {}),
      };
      return statusReader(JSON.stringify([reader]));
    },
    pull: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:pull",
      tag: WS_METHODS.vcsPull,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    refreshStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-status",
      tag: WS_METHODS.vcsRefreshStatus,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      ...refreshStatusInvalidation,
    }),
    // Outside the serial queue: it only reads status, and a checkout picked right after opening
    // the picker must not wait behind that read.
    refreshLocalStatusForPicker: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-local-status-for-picker",
      tag: WS_METHODS.vcsRefreshStatus,
      execute: (input: { readonly cwd: string; readonly omitResult?: boolean }) =>
        requestGuarded(WS_METHODS.vcsRefreshStatus, {
          cwd: input.cwd,
          localOnly: true,
          omitResult: input.omitResult ?? true,
        }),
      ...refreshStatusChangedRefs,
    }),
    createWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-worktree",
      tag: WS_METHODS.vcsCreateWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    createWorktreeAhead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-worktree-ahead",
      tag: WS_METHODS.vcsCreateWorktree,
      concurrency: { mode: "singleFlight", key: (target) => JSON.stringify(target) },
    }),
    worktreeSetup: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:worktree-setup",
      subscribe: ({ threadId }: { readonly threadId: ThreadId }) =>
        subscribe(WS_METHODS.subscribeWorktreeSetup, { threadId, includeProjectCheck: true }),
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
    }),
    cancelWorktreeSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:cancel-worktree-setup",
      tag: WS_METHODS.worktreeSetupCancel,
    }),
    removeWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:remove-worktree",
      tag: WS_METHODS.vcsRemoveWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    createRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-ref",
      tag: WS_METHODS.vcsCreateRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    switchRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:switch-ref",
      tag: WS_METHODS.vcsSwitchRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    init: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:init",
      tag: WS_METHODS.vcsInit,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
  };
}

export * from "./gitActions.ts";
export * from "./vcsAction.ts";
export * from "./vcsRef.ts";
export * from "./vcsStatusRevalidation.ts";
export { type VcsStatusError, type VcsStatusTarget } from "./vcsStatuses.ts";
export * as VcsStatuses from "./vcsStatuses.ts";
