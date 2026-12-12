import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { clientLaunchHarness } from "./handlers.test.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

it.effect("an agent asks t3_thread_launch for a VM thread with the worktree strategy", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      newWorktreesStartFromOrigin: true,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (workspaceStrategy: unknown) =>
      toolkit
        .handle("t3_thread_launch", { title: "Sandboxed", projectId, workspaceStrategy } as never)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies), Effect.exit);

    yield* launch({ type: "worktree", baseRef: "main", isolation: "vm" });
    expect(launched.map((entry) => entry.workspaceStrategy)).toEqual([
      { type: "worktree", baseRef: "main", isolation: "vm", startFromOrigin: true },
    ]);
    // A VM checks out the project's repository only.
    yield* launch({
      type: "worktree",
      baseRef: "main",
      isolation: "vm",
      repositories: [{ path: "/repo/api" }],
    });
    // On the project checkout the VM keeps its isolation; an existing worktree has no VM.
    yield* launch({ type: "root", isolation: "vm" });
    yield* launch({ type: "existing_worktree", worktreePath: "/repo-wt", isolation: "vm" });
    expect(launched.slice(1).map((entry) => entry.workspaceStrategy)).toEqual([
      { type: "root", isolation: "vm" },
    ]);
  }),
);
