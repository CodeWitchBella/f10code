import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";

import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

it.effect(
  "a VM thread's run refreshes nothing on the host, whose folder of that path isn't its",
  () => {
    const touched: Array<string> = [];
    const touch = (what: string) =>
      Effect.sync(() => {
        touched.push(what);
      });
    const threadId = ThreadId.make("thread-vm-refresh");
    const layer = RunFinalization.layerObserver.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectService.ProjectService)({
            getById: () => touch("project").pipe(Effect.as(Option.none())),
          }),
          Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
          Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => touch("entries") }),
          Layer.mock(PullRequestService.PullRequestService)({
            refreshAfterTurn: () => Effect.void,
          }),
          Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
            refreshLocalStatus: () => Effect.die("a VM thread's cwd is a guest path"),
            refreshPullRequestStatus: () => Effect.die("a VM thread's cwd is a guest path"),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                branch: "feature",
                activeRunId: null,
                isolation: "vm",
              } as OrchestrationV2ThreadShell),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const observer = yield* RunFinalization.RunFinalizationObserver;
      yield* observer.refresh({ cwd: "/repo", threadId, runId: RunId.make("completed-run") });
      assert.deepEqual(touched, []);
    }).pipe(Effect.provide(layer));
  },
);
