import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  scheduledTaskWorkspaceMode,
  scheduledTaskWorkspaceStrategy,
} from "./scheduledTaskWorktree.ts";

it.each([
  { type: "root" },
  { type: "existing_worktree", worktreePath: "/home/user/acme-app-review" },
  { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
  // A VM task re-saved from an editor must stay a VM task, never quietly run on the host.
  { type: "worktree", baseRef: "main", startFromOrigin: false, isolation: "vm" },
  { type: "root", isolation: "vm" },
] satisfies ReadonlyArray<OrchestrationV2ThreadLaunchWorkspaceStrategy>)(
  "an editor saves %j back unchanged",
  (strategy) => {
    expect(
      scheduledTaskWorkspaceStrategy({
        mode: scheduledTaskWorkspaceMode(strategy),
        baseRef: strategy.type === "worktree" ? strategy.baseRef : "main",
        startFromOrigin: strategy.type === "worktree" ? strategy.startFromOrigin === true : true,
        worktreePath: strategy.type === "existing_worktree" ? ` ${strategy.worktreePath} ` : "",
      }),
    ).toEqual(strategy);
  },
);
