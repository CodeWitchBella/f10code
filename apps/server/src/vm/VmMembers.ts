/**
 * Which threads work in a VM. A VM is named for the thread it was made for, others name it in their
 * `vmId`, and it lives until the last of them is deleted. Everything that acts on a VM for a thread,
 * or on a thread for a VM, asks here.
 */
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  ThreadId,
  threadVmId,
  VmId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const decodeThreadId = Schema.decodeOption(ThreadId);

/**
 * The VM a thread works in, also once the thread is deleted. A thread nobody knows yet, and one
 * that runs on the host, can only have its own.
 */
export const vmIdOf = Effect.fn("VmMembers.vmIdOf")(function* (threadId: ThreadId) {
  const thread = yield* (yield* ProjectionStore.ProjectionStoreV2).findThread(threadId);
  return thread === null ? VmId.make(threadId) : threadVmId(thread);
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

/** The other threads a thread shares its VM with. */
export const vmMembersBeside = (
  thread: Pick<OrchestrationV2AppThread, "id"> & Parameters<typeof threadVmId>[0],
) =>
  vmMembers(threadVmId(thread)).pipe(
    Effect.map((members) => members.filter(({ id }) => id !== thread.id)),
  );

/** The thread with its VM's access, which its own record lacks when the VM is another thread's. */
export const withVmAccess = Effect.fn("VmMembers.withAccess")(function* (
  thread: OrchestrationV2AppThread,
) {
  if (thread.isolation !== "vm" || thread.vmId === undefined) return thread;
  const record = yield* vmRecordOf(thread.id);
  const { vmAccess: _vmAccess, toolOverrides, ...own } = thread;
  const { mcpServers: _mcpServers, ...tools } = toolOverrides ?? {};
  const mcpServers = record?.toolOverrides?.mcpServers;
  return {
    ...own,
    ...(record?.vmAccess === undefined ? {} : { vmAccess: record.vmAccess }),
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
  const thread = yield* projections.findThread(threadId);
  if (thread?.isolation !== "vm") return undefined;
  if (thread.vmId === undefined) {
    // One from before subagents named their parent's VM; it has no access of its own.
    return isProviderNativeSubagentThread(thread) ? undefined : thread;
  }
  const record = yield* projections.findThread(ThreadId.make(thread.vmId));
  return record?.isolation === "vm" ? record : undefined;
});
