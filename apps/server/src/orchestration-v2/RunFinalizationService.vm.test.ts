import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

it.effect.each([
  { isolation: "vm", refreshed: [] },
  { isolation: undefined, refreshed: ["entries", "status"] },
] as const)(
  "refreshes a run's folder on the host only for a host thread, whose folder it is (isolation: $isolation)",
  ({ isolation, refreshed }) => {
    const touched: Array<string> = [];
    const touch = (what: string) => Effect.sync(() => void touched.push(what));
    const base = makeMcpTestBaseLayer({ prefix: "t3-vm-refresh-" });
    const services = Layer.mergeAll(
      WorkspaceEntries.layer,
      VcsStatusBroadcaster.layer.pipe(
        Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
        Layer.provide(
          BackgroundPolicy.layer.pipe(
            Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
          ),
        ),
      ),
      Layer.unwrap(
        Effect.map(makePullRequestServiceHarness({ providers: [] }), (harness) => harness.layer),
      ),
    ).pipe(Layer.provideMerge(base));
    const observed = Layer.mergeAll(
      Layer.effect(
        WorkspaceEntries.WorkspaceEntries,
        Effect.map(WorkspaceEntries.WorkspaceEntries, (real) => ({
          ...real,
          refresh: (...input: Parameters<typeof real.refresh>) =>
            Effect.andThen(touch("entries"), real.refresh(...input)),
        })),
      ),
      Layer.effect(
        VcsStatusBroadcaster.VcsStatusBroadcaster,
        Effect.map(VcsStatusBroadcaster.VcsStatusBroadcaster, (real) => ({
          ...real,
          refreshLocalStatus: (cwd: string) =>
            Effect.andThen(touch("status"), real.refreshLocalStatus(cwd)),
          refreshPullRequestStatus: (cwd: string) =>
            Effect.andThen(touch("pull request"), real.refreshPullRequestStatus(cwd)),
        })),
      ),
    ).pipe(Layer.provideMerge(services));
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-vm-refresh-folder-",
      });
      const threadId = ThreadId.make("thread-refresh");
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
        threadCreatedEvent(
          "event:thread-refresh",
          makeThread(threadId, now, {
            branch: "feature",
            ...(isolation === undefined ? {} : { isolation }),
          }),
          now,
        ),
      );
      const observer = yield* RunFinalization.RunFinalizationObserver;
      yield* observer.refresh({ cwd, threadId, runId: RunId.make("completed-run") });
      assert.deepEqual(touched.toSorted(), [...refreshed]);
    }).pipe(
      Effect.provide(RunFinalization.layerObserver.pipe(Layer.provideMerge(observed))),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  },
);
