import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "vite-plus/test";

import { scheduledTaskWorkspace, scheduledTaskWorkspaceStrategy } from "./scheduledTaskWorktree.ts";

const newBranch = { type: "worktree", baseRef: "main", isolation: "vm" };
const defaultBranch = { type: "root", isolation: "vm" };
const existingBranch = { type: "root", branch: "main", isolation: "vm" };

it.each([
  [newBranch, newBranch],
  [existingBranch, existingBranch],
  // One that meant the project folder's checkout runs on the default branch.
  [defaultBranch, defaultBranch],
  // A stored host strategy is saved back as the VM it runs in.
  [{ type: "worktree", baseRef: "main", startFromOrigin: false }, newBranch],
  [{ type: "root" }, defaultBranch],
  [{ type: "existing_worktree", worktreePath: "/home/user/acme-app-review" }, newBranch],
] as ReadonlyArray<
  readonly [
    OrchestrationV2ThreadLaunchWorkspaceStrategy,
    OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ]
>)("an editor saves %j back as %j", (stored, saved) => {
  expect(
    scheduledTaskWorkspaceStrategy({ ...scheduledTaskWorkspace(stored), resolvedBranch: "main" }),
  ).toEqual(saved);
});
