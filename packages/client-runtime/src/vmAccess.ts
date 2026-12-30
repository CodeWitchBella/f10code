import { AuthProvidersManageScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  isVmInternalHostName,
  normalizeVmHostName,
  threadVmId,
  VM_NETWORK_ALLOWLIST_MAX_ENTRIES,
  type VmAccessChange,
  type VmAccessView,
  type VmDownloadAccess,
  type VmForgeAccess,
  vmHostMatches,
  vmHostReach,
  VmNetworkAllowlist,
  type VmHostChoice,
  type VmNetworkAllowlistEntry,
  vmAllowlistRow,
  type VmPageBlockedHost,
  type VmReachableHosts,
  type VmState,
  type VmNetworkCredential,
} from "@t3tools/contracts/vm";
import { vmPageBlockedHosts } from "@t3tools/shared/pageNetwork";
import {
  applyVmAccessChange,
  type VmAccessOwner,
  vmHostChange,
  vmHostRow,
} from "@t3tools/shared/vmAccess";
import * as Cause from "effect/Cause";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import { shouldRetryThreadOutboxDelivery } from "./state/threadOutbox.ts";

const isAllowlist = Schema.is(VmNetworkAllowlist);

/** From the narrowest to the widest. */
export const VM_FORGE_ACCESS_LABELS = {
  off: msg({ context: "no access" })`Off`,
  read: msg({ context: "verb, access level" })`Read`,
  "open-pull-requests": msg("Read + open PRs"),
} as const satisfies Record<VmForgeAccess, unknown>;

export const VM_FORGE_ACCESS_OPTIONS = Object.keys(
  VM_FORGE_ACCESS_LABELS,
) as ReadonlyArray<VmForgeAccess>;

/**
 * Whether a VM thread's access differs from its project's. Undefined when it works in another
 * thread's VM, whose access only the server's view tells (`shared`).
 */
export function vmAccessChanged(
  thread: VmAccessOwner & Pick<OrchestrationV2AppThread, "vmId">,
): boolean | undefined {
  if (thread.vmId !== undefined) return undefined;
  return (
    thread.vmAccess !== undefined || Object.keys(thread.toolOverrides?.mcpServers ?? {}).length > 0
  );
}

/** Whether other threads work in a VM thread's folder, so its diffs can have their changes. */
export const sharesVmFolder = (state: AsyncResult.AsyncResult<VmState, unknown>): boolean =>
  AsyncResult.getOrElse(state, () => null)?.shared === "folder";

/**
 * Whether a VM thread has files to show: not before its VM exists and has the thread's branch
 * checked out, but also while that VM is stopped. Undefined until the server has said. See
 * vm-fork/hidden.md.
 */
export const vmThreadHasFiles = (
  state: AsyncResult.AsyncResult<VmState, unknown>,
): boolean | undefined => {
  const vm = AsyncResult.getOrElse(state, () => undefined);
  return vm && vm.status !== "absent" && vm.checkingOut !== true;
};

/** The hosts a VM thread's content may load from. Undefined, so none, until the server has said. */
export const vmThreadAllowlist = (
  state: AsyncResult.AsyncResult<VmState, unknown>,
): ReadonlyArray<string> | undefined => AsyncResult.getOrElse(state, () => undefined)?.allowlist;

type VmStateAtom<E> = Atom.Atom<AsyncResult.AsyncResult<VmState, E>>;

const vmStatesBeingRead = new Set<object>();

/**
 * A VM's state now; null when it isn't known in time. Undefined while an earlier tap still waits
 * for the answer, so that only one asks.
 */
async function readVmState<E>(
  registry: AtomRegistry.AtomRegistry,
  vmState: VmStateAtom<E>,
  timeout: Duration.Input,
): Promise<VmState | null | undefined> {
  if (vmStatesBeingRead.has(vmState)) return undefined;
  vmStatesBeingRead.add(vmState);
  return Effect.runPromise(
    Effect.scoped(
      AtomRegistry.mount(registry, vmState).pipe(
        Effect.andThen(AtomRegistry.getResult(registry, vmState)),
        Effect.timeout(timeout),
        Effect.orElseSucceed(() => null),
      ),
    ),
  ).finally(() => vmStatesBeingRead.delete(vmState));
}

/**
 * Whether other threads work in a thread's VM, for a question asked before acting on it. False for
 * a connection that doesn't answer in time: it can't act on the VM either. Undefined while an
 * earlier tap still waits.
 */
export async function readSharesVm<E>(
  registry: AtomRegistry.AtomRegistry,
  /** Null for a thread without a VM. */
  vmState: VmStateAtom<E> | null,
): Promise<boolean | undefined> {
  if (vmState === null) return false;
  const state = await readVmState(registry, vmState, "3 seconds");
  return state === undefined ? undefined : state?.shared !== undefined;
}

/** The same, and whether the user gave the VM credentials, which go when it is deleted. */
export async function readVmContents<E>(
  registry: AtomRegistry.AtomRegistry,
  vmState: VmStateAtom<E>,
) {
  const state = await readVmState(registry, vmState, "3 seconds");
  return state === undefined
    ? undefined
    : { shared: state?.shared !== undefined, given: state?.givenCredentials === true };
}

export const GIVEN_CREDENTIALS_GO = msg("The credentials you gave this VM are deleted too.");

export const SHARED_VM_FOLDER_DIFF = msg(
  "Other threads work in this folder too, so these diffs can include their changes.",
);

const DELETE_ONLY_VM_THREAD = msg(
  "Its VM is deleted too, and so are VMs made for its tasks, with everything in them that isn't pushed.",
);

const DELETE_VM_THREADS = msg(
  "A VM that no other thread works in is deleted too, also one made for a task, with everything in it that isn't pushed. In a VM that others work in, only the deleted threads' own folders go, with any files Git ignores there. A folder with work that is on no branch stays, and a notice in another thread says where it is.",
);

/**
 * What to say of the VMs before deleting threads. The threads a client lists leave out some that
 * work in a VM or go with their parent, so only the server's word that a VM has no other thread
 * gives the short note; the general one holds for each case. Undefined while an earlier tap still
 * waits for that word.
 */
export async function vmDeletionNotes<E>(
  registry: AtomRegistry.AtomRegistry,
  vmStateOf: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  }) => VmStateAtom<E>,
  threads: ReadonlyArray<
    Pick<OrchestrationV2AppThread, "id" | "isolation"> & { readonly environmentId: EnvironmentId }
  >,
) {
  if (!threads.some(({ isolation }) => isolation === "vm")) return [];
  const [thread, ...others] = threads;
  if (thread === undefined || others.length > 0) return [DELETE_VM_THREADS];
  const vmState = vmStateOf({
    environmentId: thread.environmentId,
    input: { threadId: thread.id },
  });
  const state = await readVmState(registry, vmState, "500 millis");
  if (state === undefined) return undefined;
  if (state === null || state.shared !== undefined) return [DELETE_VM_THREADS];
  return [DELETE_ONLY_VM_THREAD, ...(state.givenCredentials ? [GIVEN_CREDENTIALS_GO] : [])];
}

export const FORCE_STOP_SHARED_VM = msg(
  "Other threads work in this VM too. Force stop stops the whole VM, and their turns end with it.",
);

/**
 * What a draft or a scheduled task keeps after `change`, holding only choices; undefined when it
 * follows its project. The server merges a started thread's own.
 */
export function mergeVmAccessChange(
  current: VmAccessChange | undefined,
  change: VmAccessChange,
): VmAccessChange | undefined {
  const { vmAccess, toolOverrides } = applyVmAccessChange(
    applyVmAccessChange({}, current ?? {}),
    change,
  );
  const mcpServers = toolOverrides?.mcpServers;
  if (vmAccess === undefined && mcpServers === undefined) return undefined;
  return { ...vmAccess, ...(mcpServers === undefined ? {} : { mcpServers }) };
}

interface AccessRow {
  readonly on: boolean;
  readonly inherited: boolean;
  readonly source: VmAccessView["forge"]["source"];
}

function previewRows<Row extends AccessRow>(
  rows: ReadonlyArray<Row>,
  nameOf: (row: Row) => string,
  change: Readonly<Record<string, boolean | null>> | undefined,
  reset: boolean,
  /** The row a name turned on gets; null for a list only the settings add to, whose rows all stay. */
  added: ((name: string) => Row) | null,
): ReadonlyArray<Row> {
  const chosen = change ?? {};
  const seen = new Set(rows.map(nameOf));
  return [
    ...rows.flatMap((row) => {
      const name = nameOf(row);
      const value = Object.hasOwn(chosen, name) ? chosen[name] : reset ? null : undefined;
      if (value === undefined) return [row];
      if (value !== null) return [{ ...row, on: value, source: "thread" as const }];
      if (row.source !== "thread") return [row];
      return row.inherited || added === null
        ? [{ ...row, on: row.inherited, source: "project" as const }]
        : [];
    }),
    ...Object.keys(chosen).flatMap((name) =>
      added !== null && chosen[name] === true && !seen.has(name) ? [added(name)] : [],
    ),
  ];
}

function previewNetwork(
  rows: VmAccessView["network"],
  chosen: Readonly<Record<string, VmHostChoice | null>>,
  reset: boolean,
): VmAccessView["network"] {
  const known = new Set(rows.map((row) => row.entry));
  return [
    ...rows.flatMap((row) => {
      const { entry, inherited, inheritedDownload } = row;
      const choice = Object.hasOwn(chosen, entry) ? chosen[entry] : reset ? null : undefined;
      if (choice === undefined || (choice === null && row.source !== "thread")) return [row];
      if (choice === null && !inherited) return [];
      const settings = inherited
        ? inheritedDownload === undefined
          ? {}
          : { download: inheritedDownload }
        : undefined;
      const source = choice === null ? ("project" as const) : ("thread" as const);
      return [{ ...vmHostRow(entry, settings, choice ?? undefined), source }];
    }),
    ...Object.entries(chosen).flatMap(([entry, choice]) => {
      if (choice === null || known.has(entry)) return [];
      const row = { ...vmHostRow(entry, undefined, choice), source: "thread" as const };
      return row.on ? [row] : [];
    }),
  ];
}

/**
 * `view` as `change` will leave it, to show while the server works out the real one: what one
 * choice does to another, such as a wildcard it blocks, only the server's answer has.
 */
export function previewVmAccess(view: VmAccessView, change: VmAccessChange): VmAccessView {
  const reset = change.reset === true;
  const own = { on: true, inherited: false, source: "thread" as const };
  const forge = change.forge === undefined && reset ? null : change.forge;
  return {
    ...(view.shared === undefined ? {} : { shared: view.shared }),
    ...(view.startedVms === undefined ? {} : { startedVms: view.startedVms }),
    forge:
      forge === undefined || (forge === null && view.forge.source !== "thread")
        ? view.forge
        : {
            value: forge ?? view.forge.inherited,
            inherited: view.forge.inherited,
            source: forge === null ? "project" : "thread",
          },
    readableProjects: previewRows(
      view.readableProjects,
      (row) => row.projectId,
      change.readableProjects,
      reset,
      (projectId) => ({ ...own, projectId: projectId as ProjectId }),
    ),
    handedOver: [
      ...view.handedOver.filter(({ threadId }) => !reset && change.handedOver?.[threadId] !== null),
      ...Object.entries(change.handedOver ?? {}).flatMap(([id, on]) =>
        on === true && (reset || !view.handedOver.some(({ threadId }) => threadId === id))
          ? [{ threadId: id as ThreadId }]
          : [],
      ),
    ],
    network: previewNetwork(view.network, change.network ?? {}, reset),
    // One that only the thread's own choice kept listed goes with it.
    credentials: previewRows(
      view.credentials,
      (row) => row.entry,
      change.credentials,
      reset,
      null,
    ).filter((row) => row.scheme !== undefined || row.source === "thread"),
    // Only the server takes one away, so it stays until it says so.
    ...(view.given === undefined ? {} : { given: view.given }),
    ...(view.taskRaise === undefined ? {} : { taskRaise: view.taskRaise }),
    mcpServers: previewRows(
      view.mcpServers,
      (row) => row.name,
      change.mcpServers,
      reset,
      null,
    ).filter((row) => row.unavailable !== true || row.source === "thread"),
  };
}

/** What a client's lists have of a thread that a VM could read. */
type ListedThread = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "title" | "isolation" | "vmId"
> & { readonly environmentId: EnvironmentId };

/** A thread's or a project's row in the list of what a VM can read. */
export interface VmReadingRow {
  readonly key: string;
  readonly title: string;
  /** Undefined for a plain row, and for one that says only that it was chosen here. */
  readonly detail: string | undefined;
  readonly on: boolean;
  /** Chosen here rather than by the project's settings. */
  readonly own: boolean;
  /** Absent for a row that can only be dropped. */
  readonly toggle?: (on: boolean) => VmAccessChange;
  readonly undo?: { readonly removes: boolean; readonly change: VmAccessChange };
}

const FOUND_THREADS = 6;

/** What a closed list says it lets a VM read. Undefined when that is nothing. */
function vmReadingSummary(threads: number, projects: number, resolve: M) {
  if (threads === 0 && projects === 0) return undefined;
  if (projects === 0) {
    return resolve(
      msg`${plural(
        { threads },
        { one: part`${{ threads }} thread`, other: part`${{ threads }} threads` },
      )}`,
    );
  }
  if (threads === 0) {
    return resolve(
      msg`${plural(
        { projects },
        { one: part`${{ projects }} project`, other: part`${{ projects }} projects` },
      )}`,
    );
  }
  return resolve(
    msg`${plural(
      { threads },
      { one: part`${{ threads }} thread`, other: part`${{ threads }} threads` },
    )}, ${plural(
      { projects },
      { one: part`${{ projects }} project`, other: part`${{ projects }} projects` },
    )}`,
  );
}

/**
 * What a VM can read: threads handed over to it, projects whose VM threads it reads, and while
 * the user searches, other threads they can hand over.
 */
export function vmReadingRows(
  view: VmAccessView,
  target: { readonly environmentId: EnvironmentId; readonly threadId?: ThreadId | undefined },
  lists: {
    readonly projects: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ProjectId;
      readonly title: string;
    }>;
    readonly threads: ReadonlyArray<ListedThread>;
  },
  search: string,
  resolve: M = mSource,
): {
  readonly rows: ReadonlyArray<VmReadingRow>;
  readonly shown: ReadonlyArray<VmReadingRow>;
  readonly summary: string | undefined;
} {
  const threads = lists.threads.filter((thread) => thread.environmentId === target.environmentId);
  const projects = lists.projects.filter(
    (project) => project.environmentId === target.environmentId,
  );
  const titleOf = new Map(projects.map((project) => [project.id, project.title]));
  const chosen = new Map(view.readableProjects.map((row) => [row.projectId, row]));
  const handedOver = view.handedOver.map(({ threadId, title, unreadable }): VmReadingRow => ({
    key: `thread:${threadId}`,
    title:
      unreadable === "deleted"
        ? resolve(msg("Deleted thread"))
        : (title ?? threads.find(({ id }) => id === threadId)?.title ?? threadId),
    detail:
      unreadable === "host"
        ? resolve(msg("Can't be read: it doesn't run in a VM"))
        : resolve(msg("Thread, handed over")),
    on: unreadable === undefined,
    own: true,
    undo: { removes: true, change: { handedOver: { [threadId]: null } } },
  }));
  const projectRows = [
    ...projects.map(({ id }) => id),
    ...view.readableProjects
      .filter((row) => row.source === "thread" && !titleOf.has(row.projectId))
      .map((row) => row.projectId),
  ].map((id): VmReadingRow => {
    const title = titleOf.get(id);
    const row = chosen.get(id) ?? { on: false, inherited: false, source: "project" as const };
    const own = row.source === "thread";
    return {
      key: `project:${id}`,
      title: title ?? resolve(msg("Deleted project")),
      detail: undefined,
      on: row.on && title !== undefined,
      own,
      ...(title === undefined
        ? {}
        : {
            toggle: (on: boolean) => ({
              readableProjects: { [id]: on === row.inherited ? null : on },
            }),
          }),
      ...(own
        ? {
            undo: {
              removes: title === undefined,
              change: { readableProjects: { [id]: null } },
            },
          }
        : {}),
    };
  });
  const rows = [...handedOver, ...projectRows];
  const summary = vmReadingSummary(
    handedOver.filter((row) => row.on).length,
    projectRows.filter((row) => row.on).length,
    resolve,
  );
  const term = search.trim().toLowerCase();
  if (term === "") return { rows, shown: rows, summary };
  const matches = ({ title }: { readonly title: string }) => title.toLowerCase().includes(term);
  const own = threads.find(({ id }) => id === target.threadId);
  const found = threads
    .filter(
      (thread) =>
        matches(thread) &&
        vmReadingOf(view, { ...target, own }, { ...thread, threadId: thread.id }, thread) ===
          "askable",
    )
    .slice(0, FOUND_THREADS)
    .map((thread): VmReadingRow => {
      const project = titleOf.get(thread.projectId);
      return {
        key: `thread:${thread.id}`,
        title: thread.title,
        detail:
          project === undefined ? resolve(msg("Thread")) : resolve(msg`Thread in ${{ project }}`),
        on: false,
        own: false,
        toggle: (on) => ({ handedOver: { [thread.id]: on ? true : null } }),
      };
    });
  return { rows, shown: [...rows.filter(matches), ...found], summary };
}

/** Whether a VM can read a thread, and if not, whether the user can let it. */
export type VmReading = "readable" | "askable" | "deleted" | "host" | "elsewhere";

export function vmReadingOf(
  view: VmAccessView,
  vm: {
    readonly environmentId: EnvironmentId;
    /** Undefined for a thread that isn't started. */
    readonly own: Pick<OrchestrationV2AppThread, "id" | "vmId"> | null | undefined;
  },
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  /** Null for one the client doesn't list, of which only the server knows more. */
  thread: Pick<OrchestrationV2AppThread, "id" | "projectId" | "isolation" | "vmId"> | null,
): VmReading {
  if (ref.environmentId !== vm.environmentId) return "elsewhere";
  const given = view.handedOver.find(({ threadId }) => threadId === ref.threadId);
  if (given !== undefined) return given.unreadable ?? "readable";
  if (thread === null) return "askable";
  if (thread.isolation !== "vm") return "host";
  if (vm.own && threadVmId(vm.own) === threadVmId(thread)) return "readable";
  return view.readableProjects.some((row) => row.on && row.projectId === thread.projectId)
    ? "readable"
    : "askable";
}

/** What a composer says of threads mentioned in it that the VM's agent can't read. */
export function vmMentionNotice(
  mentions: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly reading: VmReading;
  }>,
  canManage: boolean,
  resolve: M = mSource,
): {
  readonly title: string;
  readonly detail: string;
  /** What letting it read them changes; null when nothing would. */
  readonly change: VmAccessChange | null;
} | null {
  const unread = mentions.filter(({ reading }) => reading !== "readable");
  const askable = unread.filter(({ reading }) => reading === "askable");
  const about = askable.length > 0 ? askable : unread;
  const [first] = about;
  if (first === undefined) return null;
  return {
    title:
      about.length === 1
        ? resolve(msg`The agent can't read ${{ thread: first.title }}`)
        : resolve(msg("The agent can't read some of the threads you mention")),
    detail:
      askable.length > 0
        ? canManage
          ? resolve(msg("A mention alone doesn't let this VM read a thread."))
          : resolve(msg("Letting it read one needs permission to manage providers."))
        : about.every(({ reading }) => reading === "elsewhere")
          ? resolve(msg("A VM can only read threads on its own machine."))
          : about.every(({ reading }) => reading === "deleted")
            ? about.length === 1
              ? resolve(msg("It was deleted."))
              : resolve(msg("They were deleted."))
            : resolve(msg("A VM can only read threads that run in one.")),
    change:
      askable.length > 0 && canManage
        ? { handedOver: Object.fromEntries(askable.map(({ threadId }) => [threadId, true])) }
        : null,
  };
}

/** The host a blocked-request notice can offer to allow, if any. */
export function allowlistCandidateHost(hostname: string): string | null {
  const host = normalizeVmHostName(hostname);
  // `*.t3.internal` denials are refused paths on T3's own guest routes, not hosts to allow.
  if (host.length === 0 || isVmInternalHostName(host)) return null;
  return host;
}

type VmHostRow = ReturnType<typeof vmAllowlistRow>;

/** A thread also lists the hosts turned off for it. */
type ListedHost = VmHostRow & { readonly on?: boolean; readonly blockedBy?: string };

/**
 * The entry a draft adds to a project's VM network allowlist, or why it can't. Matching is
 * case-insensitive and `*.example.com` covers only the names below `example.com`, as in the proxy.
 */
export function validateVmAllowlistEntry(
  draft: string,
  rows: ReadonlyArray<ListedHost>,
  resolve: M = mSource,
  /** To add it as download only. */
  download?: VmDownloadAccess,
): {
  readonly entry: string | null;
  readonly error: string | null;
} {
  const entry = normalizeVmHostName(draft);
  if (entry.length === 0) return { entry: null, error: null };
  const refuse = (error: string) => ({ entry: null, error });
  if (/^[^:]+:\d+$/u.test(entry)) {
    return refuse(
      resolve(msg("Leave out the port. VM threads reach allowed hosts on port 443 only.")),
    );
  }
  if (/^\[?[\d.a-f]*:[\d.:a-f]*\]?$/u.test(entry) || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(entry)) {
    return refuse(resolve(msg("Use a host name. VM threads can't reach IP addresses.")));
  }
  if (isVmInternalHostName(entry)) {
    return refuse(resolve(msg("T3 Code's own VM hosts can't be added.")));
  }
  if (!isAllowlist([entry])) {
    return refuse(
      resolve(
        msg(
          "Enter a host name such as registry.npmjs.org, or *.example.com for every name below example.com.",
        ),
      ),
    );
  }
  const listed = rows.find((row) => row.entry === entry);
  if (listed?.blockedBy !== undefined) {
    return refuse(resolve(msg`Off while ${{ host: listed.blockedBy }} is off.`));
  }
  if (listed?.on === false) {
    return refuse(resolve(msg("Turned off. Turn it on in the list.")));
  }
  if (listed !== undefined) return refuse(resolve(msg("Already on the allowlist.")));
  // Under a wildcard, an entry that takes the same adds nothing.
  const reachable = rows.filter((row) => row.on !== false);
  const wildcard = reachable
    .filter((row) => vmHostMatches(row.entry, entry))
    .reduce<VmHostRow | undefined>(
      (best, row) => (best === undefined || row.entry.length > best.entry.length ? row : best),
      undefined,
    );
  if (wildcard !== undefined && Equal.equals(wildcard.download, download)) {
    return refuse(resolve(msg`Already allowed by ${{ wildcard: wildcard.entry }}.`));
  }
  if (reachable.length >= VM_NETWORK_ALLOWLIST_MAX_ENTRIES) {
    return refuse(resolve(msg("The allowlist holds up to 200 hosts.")));
  }
  return { entry, error: null };
}

/** Registries that threads usually only download from. Not hosts that also serve anyone's uploads. */
const SUGGESTED_DOWNLOADS: Readonly<Record<string, VmDownloadAccess>> = {
  "registry.npmjs.org": { registry: "npm" },
  "registry.yarnpkg.com": { registry: "npm" },
  "pypi.org": {},
  "files.pythonhosted.org": {},
  "crates.io": {},
  "index.crates.io": {},
  "static.crates.io": {},
  "sh.rustup.rs": {},
  "static.rust-lang.org": {},
  "releases.astral.sh": {},
  "proxy.golang.org": {},
  "sum.golang.org": {},
  "rubygems.org": {},
  "index.rubygems.org": {},
  "repo.packagist.org": {},
  "deb.debian.org": {},
  "snapshot.debian.org": {},
};

export const suggestedVmDownload = (entry: string): VmDownloadAccess | undefined =>
  Object.hasOwn(SUGGESTED_DOWNLOADS, entry) ? SUGGESTED_DOWNLOADS[entry] : undefined;

/** A type picked by hand for the host being typed. It holds for that host only. */
export interface VmPickedReach {
  readonly entry: string;
  readonly next: "all" | VmDownloadAccess;
}

/**
 * The host a draft adds and what it takes: what was picked for that very host, else download only
 * for a known registry and all requests for any other.
 */
export function vmHostToAdd(
  draft: string,
  picked: VmPickedReach | null,
  rows: ReadonlyArray<ListedHost>,
  resolve: M = mSource,
): {
  /** The typed name, also where it can't be added as `download`. */
  readonly host: string;
  /** Undefined for all requests. */
  readonly download: VmDownloadAccess | undefined;
  /** Whether some type can be picked with which the host can be added. */
  readonly addable: boolean;
  /** Null when it can't be added as `download`. */
  readonly entry: string | null;
  readonly error: string | null;
} {
  const host = normalizeVmHostName(draft);
  const reach = picked?.entry === host ? picked.next : (suggestedVmDownload(host) ?? "all");
  const download = reach === "all" ? undefined : reach;
  const { entry, error } = validateVmAllowlistEntry(draft, rows, resolve, download);
  // A wildcard that takes the same leaves the other type to pick.
  const other = download === undefined ? {} : undefined;
  const addable =
    entry !== null || validateVmAllowlistEntry(draft, rows, resolve, other).entry !== null;
  return { host, download, addable, entry, error };
}

const NPM_REGISTRY: VmDownloadAccess = { registry: "npm" };

/** What a host's row says it takes. */
export function vmReachLabel(download: VmDownloadAccess | undefined, resolve: M = mSource): string {
  if (download === undefined) return resolve(msg("All requests"));
  if (download.registry === undefined) return resolve(msg("Download only"));
  return download.audit === false
    ? resolve(msg("Download only, npm without audit"))
    : resolve(msg("Download only, npm"));
}

export const VM_DOWNLOAD_ONLY_ABOUT = msg(
  "Download only: T3 Code decrypts the host's traffic and refuses uploads. The address of a download can still carry data out. Previews and visuals load nothing from it.",
);

export interface VmReachChoice {
  readonly id: "all" | "download" | "npm" | "audit";
  readonly label: string;
  readonly detail: string;
  readonly on: boolean;
  /** What the host takes after picking this. */
  readonly next: "all" | VmDownloadAccess;
}

/** What can be picked for a host: one of `reach`, and `options` that come with download only. */
export function vmReachChoices(
  entry: string,
  download: VmDownloadAccess | undefined,
  resolve: M = mSource,
): {
  readonly reach: ReadonlyArray<VmReachChoice>;
  readonly options: ReadonlyArray<VmReachChoice>;
} {
  const npm = download?.registry !== undefined;
  const audit = download?.audit !== false;
  return {
    reach: [
      {
        id: "all",
        label: resolve(msg("All requests")),
        detail: resolve(msg("Downloads and uploads.")),
        on: download === undefined,
        next: "all",
      },
      {
        id: "download",
        label: resolve(msg("Download only")),
        detail: resolve(
          msg(
            "T3 Code decrypts this host's traffic and refuses uploads. The address of a download can still carry data out. Previews and visuals load nothing from it.",
          ),
        ),
        on: download !== undefined,
        next: download ?? suggestedVmDownload(entry) ?? {},
      },
    ],
    options: [
      ...(download === undefined
        ? []
        : [
            {
              id: "npm" as const,
              label: resolve(msg("npm registry")),
              detail: resolve(msg("Also a private one.")),
              on: npm,
              next: npm ? {} : NPM_REGISTRY,
            },
          ]),
      ...(npm
        ? [
            {
              id: "audit" as const,
              label: resolve(msg("Allow npm audit")),
              detail: resolve(msg("Sends the registry the list of packages.")),
              on: audit,
              next: audit ? { ...NPM_REGISTRY, audit: false as const } : NPM_REGISTRY,
            },
          ]
        : []),
    ],
  };
}

type NetworkRow = VmAccessView["network"][number];

/** The change for what a host's row takes. Back to what the settings say follows them again. */
export function vmRowReachChange(row: NetworkRow, next: "all" | VmDownloadAccess): VmAccessChange {
  const follows =
    row.inherited &&
    (next === "all"
      ? row.inheritedDownload === undefined
      : row.inheritedDownload !== undefined && Equal.equals(next, row.inheritedDownload));
  return vmHostChange(row.entry, follows ? null : next);
}

/**
 * The change for a row's switch. An added host stays listed while it's off; its Remove button drops
 * it. On, a host takes what it did before, which its row says while it is off.
 */
export const vmRowSwitchChange = (row: NetworkRow, on: boolean): VmAccessChange =>
  on
    ? vmRowReachChange(row, row.download ?? "all")
    : {
        network: {
          [row.entry]: row.download === undefined ? false : { ...row.download, off: true },
        },
      };

/** The hosts a VM may reach, going by its access rows. */
function vmViewHosts({ network }: VmAccessView): VmReachableHosts {
  const on = network.filter((row) => row.on);
  return {
    allowlist: on.filter(({ download }) => download === undefined).map(({ entry }) => entry),
    downloadHosts: on.flatMap(({ entry, download }) =>
      download === undefined ? [] : [{ host: entry, ...download }],
    ),
  };
}

/** What a VM may do at `hostname`, going by its access rows. */
export const vmViewReach = (view: VmAccessView, hostname: string) =>
  vmHostReach(vmViewHosts(view), hostname);

/** Whether pages still can't load some of the hosts they were refused. */
export const vmPageStillBlocked = (
  view: VmAccessView,
  blocked: ReadonlyArray<VmPageBlockedHost>,
): boolean =>
  vmPageBlockedHosts(
    vmViewHosts(view),
    blocked.map(({ hostname }) => hostname),
  ).length > 0;

/** Lets a VM do everything at these entries. */
const vmAllowAllChange = (entries: ReadonlyArray<string>): VmAccessChange => ({
  network: Object.fromEntries(entries.map((entry) => [entry, true])),
});

const NAMED_HOSTS = 3;

const nameHosts = (hosts: ReadonlyArray<string>) =>
  hosts.length > NAMED_HOSTS
    ? `${hosts.slice(0, NAMED_HOSTS).join(", ")} (+${hosts.length - NAMED_HOSTS})`
    : hosts.join(", ");

/** What to ask before a VM may send anything to some hosts. A page can choose which, and their order. */
export interface VmAllowQuestion {
  readonly title: string;
  /** Names every host that `change` allows, which `title` does for only one. */
  readonly message: string;
  readonly change: VmAccessChange;
}

function vmAllowQuestion(
  entries: ReadonlyArray<string>,
  effect: string,
  resolve: M,
): VmAllowQuestion {
  const change = vmAllowAllChange(entries);
  const [host] = entries;
  if (entries.length === 1 && host !== undefined && !host.startsWith("*.")) {
    return { title: resolve(msg`Allow all requests to ${{ host }}?`), message: effect, change };
  }
  const list = entries.map((entry) =>
    entry.startsWith("*.")
      ? resolve(msg`${{ wildcard: entry }} (every name below ${{ name: entry.slice(2) }})`)
      : entry,
  );
  return {
    title: resolve(msg("Allow all requests to these hosts?")),
    message: [effect, "", ...list].join("\n"),
    change,
  };
}

/** What to ask before a turn's refused upload is allowed. */
export const vmAllowHostQuestion = (host: string, resolve: M = mSource): VmAllowQuestion =>
  vmAllowQuestion(
    [host],
    resolve(msg`Everything in this thread's VM can then send data to ${{ host }}.`),
    resolve,
  );

/** What to say under a page that was refused download-only hosts, and what allowing them asks. */
export function vmPageBlockedNotice(
  blocked: ReadonlyArray<VmPageBlockedHost>,
  canManage: boolean,
  resolve: M = mSource,
): {
  readonly title: string;
  readonly detail: string;
  /** Without permission to change it, null. */
  readonly allow: VmAllowQuestion | null;
} {
  const hosts = nameHosts(blocked.map(({ hostname }) => hostname));
  const entries = [...new Set(blocked.flatMap(({ allow }) => allow))];
  const why = resolve(msg("Pages can't use download-only hosts, or a wildcard that covers one."));
  const permission = resolve(msg("Allowing all requests needs permission to manage providers."));
  return {
    title: resolve(msg`Not loaded: ${{ hosts }}`),
    detail: canManage ? why : `${why} ${permission}`,
    allow: canManage
      ? vmAllowQuestion(
          entries,
          resolve(
            msg(
              "This page can then load from there, and everything in this thread's VM can send data there.",
            ),
          ),
          resolve,
        )
      : null,
  };
}

/** The settings' hosts by name, so a choice doesn't move its row. */
export const vmHostRows = (
  allowlist: ReadonlyArray<VmNetworkAllowlistEntry>,
): ReadonlyArray<VmHostRow> =>
  allowlist.map(vmAllowlistRow).sort((left, right) => (left.entry < right.entry ? -1 : 1));

/** The settings' list after a choice for one host. */
export const setVmHost = (
  allowlist: ReadonlyArray<VmNetworkAllowlistEntry>,
  entry: string,
  reach: "all" | "off" | VmDownloadAccess,
): Array<VmNetworkAllowlistEntry> => [
  ...allowlist.filter((host) => vmAllowlistRow(host).entry !== entry),
  ...(reach === "off" ? [] : [reach === "all" ? entry : { host: entry, ...reach }]),
];

/** How the settings offer a credential; a PyPI token is a password for the user name `__token__`. */
export type VmCredentialKind = "pypi" | "bearer" | "basic" | "header";

export const PYPI_USER = "__token__";

export const VM_CREDENTIAL_KIND_LABELS = {
  pypi: msg("PyPI token"),
  bearer: msg("Bearer token"),
  basic: msg("User name and password"),
  header: msg("Custom header"),
} as const satisfies Record<VmCredentialKind, unknown>;

/** What a row says of a credential given to one VM, which no choice for the project undoes. */
export function vmGivenCredentialDetail(
  { reachable, replacedBy }: NonNullable<VmAccessView["given"]>[number],
  resolve: M = mSource,
): string {
  if (replacedBy !== undefined) {
    return resolve(msg`Not used: the project has a credential for ${{ host: replacedBy }}`);
  }
  return reachable
    ? resolve(msg("Given to this VM alone"))
    : resolve(msg("Not sent: its host isn't allowed"));
}

export function vmCredentialKind(
  credential: Pick<VmNetworkCredential, "scheme" | "name">,
): VmCredentialKind {
  return credential.scheme === "basic" && credential.name === PYPI_USER
    ? "pypi"
    : credential.scheme;
}

/** The access a save sends: only an edited one, since sending any needs `providers:manage`. */
export function vmAccessInput(
  vmAccess: VmAccessChange | undefined,
  projectId: string,
  saved: Pick<ScheduledTask, "projectId" | "vmAccess"> | null,
): { readonly vmAccess?: VmAccessChange | null } {
  // The server drops a moved task's access by itself.
  const kept = saved?.projectId === projectId ? saved.vmAccess : undefined;
  return Equal.equals(vmAccess, kept) ? {} : { vmAccess: vmAccess ?? null };
}

/** Whether a failed save may still have reached the server, as opposed to one it refused. */
export function isVmAccessSaveUnconfirmed(cause: Cause.Cause<unknown>): boolean {
  return Cause.hasInterruptsOnly(cause) || shouldRetryThreadOutboxDelivery(Cause.squash(cause));
}

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/** Why a launch failed when it was only the draft's own access that this connection can't set. */
export function vmAccessLaunchRefusal(
  error: unknown,
  vmAccess: VmAccessChange | undefined,
  resolve: M = mSource,
): string | null {
  if (
    vmAccess === undefined ||
    !isAuthorizationError(error) ||
    error.requiredPermission !== AuthProvidersManageScope
  ) {
    return null;
  }
  return resolve(
    msg(
      "This connection can't change VM access. To start this thread, choose Follow the project in its access.",
    ),
  );
}
