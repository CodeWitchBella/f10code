import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import { clientLaunchHarness } from "./handlers.test.ts";

it.effect("an agent asks t3_thread_launch for a VM thread with the worktree strategy", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const launch = (workspaceStrategy: unknown) =>
      call("t3_thread_launch", { title: "Sandboxed", projectId, workspaceStrategy } as never).pipe(
        Effect.exit,
      );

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
    // On the project checkout the VM keeps its isolation; no VM runs in an existing worktree.
    yield* launch({ type: "root", isolation: "vm" });
    yield* launch({ type: "existing_worktree", worktreePath: "/repo-wt" });
    expect(launched.slice(1).map((entry) => entry.workspaceStrategy)).toEqual([
      { type: "root", isolation: "vm" },
    ]);
  }).pipe(Effect.scoped),
);
