/** The servers that run in a thread's VM, for the people who may open one. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer, DiscoveredLocalServerList } from "@t3tools/contracts/preview";
import type { VmId } from "@t3tools/contracts/vm";
import { makeGuestServerReader, type VmGuestServer } from "@t3tools/vm-firecracker/guest-servers";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { vmIdOf } from "./VmMembers.ts";

const POLL_INTERVAL = "3 seconds";

const NONE: ReadonlyArray<DiscoveredLocalServer> = [];
const none = Stream.make(NONE);

const toServer = ({ port, processName }: VmGuestServer): DiscoveredLocalServer => ({
  host: "localhost",
  port,
  url: `http://localhost:${port}`,
  processName,
  // Its number is the guest's, which nothing on the host may act on.
  pid: null,
  terminal: null,
});

const sameServers = (
  left: ReadonlyArray<DiscoveredLocalServer>,
  right: ReadonlyArray<DiscoveredLocalServer>,
) => JSON.stringify(left) === JSON.stringify(right);

export class VmServers extends Context.Service<
  VmServers,
  {
    /**
     * The current list, then every change. It only looks into a VM that runs already and never
     * keeps one awake. A hibernated VM's servers stay listed, since opening one resumes them.
     */
    readonly watch: (threadId: ThreadId) => Stream.Stream<DiscoveredLocalServerList>;
  }
>()("t3/vm/VmServers") {}

export const layer = Layer.effect(
  VmServers,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtime = yield* VmRuntime;
    // What a hibernated VM ran when it was last read.
    const lastRead = new Map<VmId, ReadonlyArray<DiscoveredLocalServer>>();
    return VmServers.of({
      watch: (threadId) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const thread = yield* projections.findThread(threadId);
            if (thread?.isolation !== "vm") return none;
            const vmId = yield* vmIdOf(threadId);
            const read = (yield* makeGuestServerReader(vmId)).pipe(
              Effect.provideService(VmRuntime, runtime),
            );
            return runtime.state(vmId).pipe(
              Stream.map(({ status, hibernated }) =>
                status === "running" ? "running" : hibernated ? "hibernated" : status,
              ),
              Stream.changes,
              Stream.switchMap((status) =>
                status === "running"
                  ? Stream.fromEffectSchedule(read, Schedule.spaced(POLL_INTERVAL)).pipe(
                      Stream.filter((servers) => servers !== undefined),
                      Stream.map((servers) => servers.map(toServer)),
                      Stream.tap((servers) => Effect.sync(() => lastRead.set(vmId, servers))),
                    )
                  : status === "hibernated"
                    ? Stream.sync(() => lastRead.get(vmId) ?? NONE)
                    : status === "stopped" || status === "absent"
                      ? Stream.sync(() => {
                          lastRead.delete(vmId);
                          return NONE;
                        })
                      : Stream.empty,
              ),
            );
          }).pipe(
            Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
            Effect.provideService(VmRuntime, runtime),
            Effect.catch((cause) =>
              Effect.logWarning("Could not read which VM a thread works in", {
                threadId,
                cause,
              }).pipe(Effect.as(none)),
            ),
          ),
        ).pipe(
          Stream.changesWith(sameServers),
          Stream.mapEffect((servers) =>
            Effect.map(DateTime.now, (now) => ({ servers, scannedAt: DateTime.formatIso(now) })),
          ),
        ),
    });
  }),
);
