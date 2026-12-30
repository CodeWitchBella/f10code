import { createGitEnvironmentAtoms } from "@t3tools/client-runtime/state/git";
import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/vcs";

import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { foregroundReturnsAtom } from "./foregroundReturns.ts";
import { appAtomRegistry } from "./registry.ts";

/** Checks out a pull request's worktree for a thread started from it. */
export const gitEnvironment = createGitEnvironmentAtoms(connectionAtomRuntime);
/** Branches and worktrees of a project folder, as apps/mobile's new-task branch picker reads them. */
export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime, {
  returnsAtom: foregroundReturnsAtom,
});
/** Runs and tracks git actions per checkout, like apps/mobile's; the thread shows their progress. */
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);

/** Asks the remote for its branches when a branch picker opens; the list updates once they arrive. */
export function useRefreshVmBranches(environmentId: EnvironmentId | null, cwd: string): void {
  useEffect(() => {
    if (environmentId === null || cwd === "") return;
    void runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshVmBranches,
      { environmentId, input: { cwd } },
      { reportFailure: false },
    );
  }, [environmentId, cwd]);
}
