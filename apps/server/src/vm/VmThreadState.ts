import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadVmId, VmId, type VmState, vmThreadFolder } from "@t3tools/contracts/vm";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { VmAccess } from "./VmAccess.ts";
import { VmNetworkProxy } from "./VmNetworkProxy.ts";
import { VmGivenCredentials } from "./VmGivenCredentials.ts";
import { vmIdOf, vmMembers } from "./VmMembers.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";

const sharingOf = Effect.fn("VmThreadState.sharingOf")(function* (threadId: ThreadId, vmId: VmId) {
  const members = yield* vmMembers(vmId);
  const others = members.filter(({ id }) => id !== threadId);
  if (others.length === 0) return undefined;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = yield* projections.findThread(threadId);
  return thread !== null && others.some((other) => vmThreadFolder(other) === vmThreadFolder(thread))
    ? ("folder" as const)
    : ("vm" as const);
});

/**
 * A thread's VM as clients see it. Who shares it comes from here, since the threads a client lists
 * leave out idle subagents.
 */
export const vmThreadState = (threadId: ThreadId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const runtime = yield* VmRuntime;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const vmId = yield* vmIdOf(threadId).pipe(
        // One that can't be read is asked for under its own id, as one not projected yet is.
        Effect.orElseSucceed(() => VmId.make(threadId)),
      );
      const joinedOrLeft = threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            (event.type === "thread.created" || event.type === "thread.deleted") &&
            event.payload.isolation === "vm" &&
            threadVmId(event.payload) === vmId,
        ),
        Stream.orElseSucceed(() => undefined),
      );
      const shared = Stream.succeed(undefined).pipe(
        Stream.merge(joinedOrLeft),
        Stream.mapEffect(() =>
          sharingOf(threadId, vmId).pipe(Effect.orElseSucceed(() => undefined)),
        ),
        Stream.changes,
      );
      const given = yield* VmGivenCredentials;
      const hasGiven = Stream.succeed(undefined).pipe(
        Stream.merge(given.changes),
        Stream.mapEffect(() =>
          given.list(vmId).pipe(
            Effect.map((credentials) => credentials.length > 0),
            Effect.orElseSucceed(() => false),
          ),
        ),
        Stream.changes,
      );
      const access = yield* VmAccess;
      const allowlist = Stream.succeed(undefined).pipe(
        Stream.merge(access.changes),
        Stream.mapEffect(() => access.forThread(threadId)),
        Stream.map(
          (current) =>
            current && [
              ...current.access.allowlist,
              ...current.access.downloadHosts.map(({ host }) => host),
            ],
        ),
        Stream.changesWith((a, b) => Equal.equals(a, b)),
      );
      const previewBlocked = (yield* VmNetworkProxy).previewBlocked(vmId);
      const workspace = yield* VmThreadWorkspace;
      return runtime.state(vmId).pipe(
        Stream.zipLatestWith(shared, (state, sharing): VmState =>
          sharing === undefined ? state : { ...state, shared: sharing },
        ),
        Stream.zipLatestWith(hasGiven, (state, has) =>
          has ? { ...state, givenCredentials: true as const } : state,
        ),
        Stream.zipLatestWith(allowlist, (state, hosts): VmState =>
          hosts === undefined ? state : { ...state, allowlist: hosts },
        ),
        Stream.zipLatestWith(previewBlocked, (state, blocked): VmState =>
          blocked.length === 0 ? state : { ...state, previewBlocked: blocked },
        ),
        Stream.zipLatestWith(workspace.checkingOut(vmId), (state, checkingOut) =>
          checkingOut ? { ...state, checkingOut: true as const } : state,
        ),
      );
    }),
  );
