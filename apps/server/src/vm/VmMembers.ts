/**
 * Which threads work in a VM. A VM is named for the thread it was made for, others name it in their
 * `vmId`, and it lives until the last of them is deleted. Everything that acts on a VM for a thread,
 * or on a thread for a VM, asks here.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { threadVmId, VmId } from "@t3tools/contracts/vm";
import { vmAccessForNewVm } from "@t3tools/shared/vmAccess";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const decodeThreadId = Schema.decodeOption(ThreadId);

/** What a thread in another's VM may reach can't be known without the record of that VM. */
export class VmRecordMissingError extends Schema.TaggedError<VmRecordMissingError>()(
  "VmRecordMissingError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `The access of the VM that thread ${this.threadId} works in could not be found.`;
  }
}

/** A thread, or for a native subagent the closest parent that is none or that `found` takes. */
export const outsideSubagents = Effect.fnUntraced(function* (
  threadId: ThreadId,
  found: (thread: OrchestrationV2AppThread) => boolean = () => false,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const seen = new Set<ThreadId>();
  let thread = yield* projections.findThread(threadId);
  while (
    thread !== null &&
    !found(thread) &&
    isProviderNativeSubagentThread(thread) &&
    thread.lineage.parentThreadId !== null &&
    !seen.has(thread.id)
  ) {
    seen.add(thread.id);
    thread = yield* projections.findThread(thread.lineage.parentThreadId);
  }
  return thread;
});

/**
 * The thread that says which VM a thread works in: itself, or for a native subagent from before
 * those named their VM, the closest parent that does.
 */
const vmNamer = (threadId: ThreadId) =>
  outsideSubagents(threadId, ({ vmId }) => vmId !== undefined);

/**
 * The VM a thread works in, also once the thread is deleted. A thread nobody knows yet, and one
 * that runs on the host, can only have its own.
 */
export const vmIdOf = Effect.fn("VmMembers.vmIdOf")(function* (threadId: ThreadId) {
  const namer = yield* vmNamer(threadId);
  return namer === null ? VmId.make(threadId) : threadVmId(namer);
});

/**
 * The threads whose VM this is: the one it is named for first, then the oldest. Not those of native
 * subagents, which run inside their parent's session and end with it.
 */
export const vmMembers = Effect.fn("VmMembers.list")(function* (vmId: VmId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* Effect.forEach(
    yield* projections.listThreadIdsOfVm(vmId),
    projections.findThread,
  );
  const members = threads.filter(
    (thread): thread is OrchestrationV2AppThread =>
      thread !== null && thread.deletedAt === null && !isProviderNativeSubagentThread(thread),
  );
  return [
    ...members.filter((thread) => thread.id === ThreadId.make(vmId)),
    ...members.filter((thread) => thread.id !== ThreadId.make(vmId)),
  ];
});

/** A VM, or one made for the task of an agent in it, and so on: what those agents do together. */
export interface VmTree {
  /** The first VM. A user started its first thread, or an agent outside any VM. */
  readonly root: VmId;
  /** The others. */
  readonly vmIds: ReadonlySet<VmId>;
  /** The threads in them all that are not deleted, by the VM they work in. */
  readonly threads: ReadonlyMap<ThreadId, VmId>;
}

type VmThreadLink = Effect.Success<
  ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["listVmThreadLinks"]>
>[number];

const vmOf = (link: VmThreadLink) => link.vmId ?? VmId.make(link.id);

/** The VMs that a VM comes from, nearest first: the one whose agent asked for it, and so on. */
const vmMakers = (links: ReadonlyArray<VmThreadLink>) => {
  const byId = new Map(links.map((link) => [link.id, link]));
  return (vmId: VmId): ReadonlyArray<VmId> => {
    const makers = new Set<VmId>();
    let vm = vmId;
    while (true) {
      const madeBy = byId.get(ThreadId.make(vm))?.delegatedBy;
      const maker = madeBy === undefined ? undefined : byId.get(madeBy);
      if (maker === undefined) break;
      vm = vmOf(maker);
      if (vm === vmId || makers.has(vm)) break;
      makers.add(vm);
    }
    return [...makers];
  };
};

/**
 * The VMs that come from another, with the ones they come from. The nearest to a first VM go first.
 * Deleted threads still link them, and only VMs that a thread is left in count.
 */
export const vmsFromOthers = Effect.fn("VmMembers.fromOthers")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const links = yield* projections.listVmThreadLinks();
  const makersOf = vmMakers(links);
  return [...new Set(links.filter((link) => !link.deleted).map(vmOf))]
    .map((vmId) => ({ vmId, makers: makersOf(vmId) }))
    .filter(({ makers }) => makers.length > 0)
    .toSorted((left, right) => left.makers.length - right.makers.length);
});

/** Whether a thread's record is the one that holds a VM's access. */
export const holdsVmAccess = (
  thread: OrchestrationV2AppThread | null,
): thread is OrchestrationV2AppThread =>
  thread?.isolation === "vm" &&
  thread.vmId === undefined &&
  !isProviderNativeSubagentThread(thread);

/** The records of the VMs that come from a thread's, the nearest first. */
export const vmRecordsBelow = Effect.fn("VmMembers.recordsBelow")(function* (
  record: OrchestrationV2AppThread,
) {
  if (!holdsVmAccess(record)) return [];
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const below = (yield* vmsFromOthers()).filter(({ makers }) =>
    makers.includes(threadVmId(record)),
  );
  const records = yield* Effect.forEach(below, ({ vmId }) =>
    projections.findThread(ThreadId.make(vmId)),
  );
  return records.filter(holdsVmAccess);
});

/**
 * The tree a VM belongs to. The server alone writes the lineage it goes by and never changes it, so
 * no guest leaves its tree.
 */
export const vmTreeOf = Effect.fn("VmMembers.treeOf")(function* (vmId: VmId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const links = yield* projections.listVmThreadLinks();
  const makersOf = vmMakers(links);
  const rootOf = (start: VmId) => makersOf(start).at(-1) ?? start;
  const root = rootOf(vmId);
  const members = links.filter((link) => !link.deleted && rootOf(vmOf(link)) === root);
  const threads = new Map(members.map((link) => [link.id, vmOf(link)]));
  const vmIds = new Set(threads.values());
  vmIds.delete(root);
  return { root, vmIds, threads } satisfies VmTree;
});

/**
 * The first VM of a VM's tree, remembered: it never changes, and finding it reads every VM thread,
 * which a guest could ask for over and over while its calls are refused.
 */
export const makeVmRootOf = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const roots = yield* Cache.makeWith(
    (vmId: VmId) =>
      vmTreeOf(vmId).pipe(
        Effect.map(({ root }) => root),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      ),
    {
      capacity: 1000,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  return (vmId: VmId) => Cache.get(roots, vmId);
});

/** The other threads a thread shares its VM with. */
export const vmMembersBeside = (
  thread: Pick<OrchestrationV2AppThread, "id"> & Parameters<typeof threadVmId>[0],
) =>
  vmMembers(threadVmId(thread)).pipe(
    Effect.map((members) => members.filter(({ id }) => id !== thread.id)),
  );

/**
 * The thread with its VM's access, which its own record lacks when the VM is another thread's. As a
 * session or another VM takes it over: without the threads handed over to this one.
 */
export const withVmAccess = Effect.fn("VmMembers.withAccess")(function* (
  thread: OrchestrationV2AppThread,
) {
  if (thread.isolation !== "vm") return thread;
  if (thread.vmId === undefined && !isProviderNativeSubagentThread(thread)) {
    const { vmAccess: _vmAccess, ...own } = thread;
    const vmAccess = vmAccessForNewVm(thread.vmAccess);
    return { ...own, ...(vmAccess === undefined ? {} : { vmAccess }) };
  }
  const record = yield* vmRecordOf(thread.id);
  if (record === undefined) return yield* new VmRecordMissingError({ threadId: thread.id });
  const { vmAccess: _vmAccess, toolOverrides, ...own } = thread;
  const { mcpServers: _mcpServers, ...tools } = toolOverrides ?? {};
  const mcpServers = record.toolOverrides?.mcpServers;
  const vmAccess = vmAccessForNewVm(record.vmAccess);
  return {
    ...own,
    ...(vmAccess === undefined ? {} : { vmAccess }),
    toolOverrides: { ...tools, ...(mcpServers === undefined ? {} : { mcpServers }) },
  };
});

/**
 * The thread that a request from a VM counts as: the one it claims to be from, or the VM's first.
 * Undefined for a claim that names none of the VM's threads. Attribution, never authorization: any
 * process in a VM can claim any of them.
 */
export const claimedVmMember = Effect.fn("VmMembers.claimed")(function* (
  vmId: VmId,
  claim: string | undefined,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const id = decodeThreadId(claim ?? vmId);
  const claimed = Option.isNone(id) ? null : yield* projections.findThread(id.value);
  if (
    claimed?.isolation === "vm" &&
    claimed.deletedAt === null &&
    threadVmId(claimed) === vmId &&
    !isProviderNativeSubagentThread(claimed)
  ) {
    return claimed.id;
  }
  return claim === undefined ? (yield* vmMembers(vmId))[0]?.id : undefined;
});

/**
 * The thread that holds what belongs to a whole VM (its access, the MCP servers chosen for it): the
 * one it is named for, which keeps its record once it is deleted. Undefined for a thread without a
 * VM.
 */
export const vmRecordOf = Effect.fn("VmMembers.recordOf")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const namer = yield* vmNamer(threadId);
  if (namer?.isolation !== "vm") return undefined;
  const record =
    namer.vmId === undefined ? namer : yield* projections.findThread(ThreadId.make(namer.vmId));
  return record?.isolation === "vm" && !isProviderNativeSubagentThread(record) ? record : undefined;
});
