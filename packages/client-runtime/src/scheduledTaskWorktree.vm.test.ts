import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  scheduledTaskWorkspaceMode,
  scheduledTaskWorkspaceStrategy,
} from "./scheduledTaskWorktree.ts";

const vmWorktree = { type: "worktree", baseRef: "main", startFromOrigin: false, isolation: "vm" };

it.each([
  [vmWorktree, vmWorktree],
  [
    { type: "root", isolation: "vm" },
    { type: "root", isolation: "vm" },
  ],
  // A stored host strategy is saved back as the VM it runs in.
  [{ type: "worktree", baseRef: "main", startFromOrigin: false }, vmWorktree],
  [{ type: "root" }, { type: "root", isolation: "vm" }],
  [{ type: "existing_worktree", worktreePath: "/home/user/acme-app-review" }, vmWorktree],
] as ReadonlyArray<
  readonly [
    OrchestrationV2ThreadLaunchWorkspaceStrategy,
    OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ]
>)("an editor saves %j back as %j", (stored, saved) => {
  expect(
    scheduledTaskWorkspaceStrategy({
      mode: scheduledTaskWorkspaceMode(stored),
      baseRef: "main",
      startFromOrigin: false,
    }),
  ).toEqual(saved);
});
