import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { refSearchMatcher, sanitizeNewRefName } from "@t3tools/shared/git";

/** An empty branch is automatic: the project's default branch, else `main` or `master`. */
export function scheduledTaskBranch(
  branch: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(branch);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  return "main";
}

// Git refs cannot hold ASCII whitespace, so `feature login` searches as `feature-login`.
export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const matches = refSearchMatcher(sanitizeNewRefName(query));
  return refs.filter((ref) => !ref.isRemote && matches(ref.name));
}

/** What a task's VM works on: a branch of its own for each run, or one the remote has. */
export type ScheduledTaskWorkspaceMode = "new-branch" | "existing-branch";

/**
 * A stored strategy as a task editor shows it. No branch means the project's default one. A task
 * from before every run was a VM can still name a host checkout, which no longer runs.
 */
export function scheduledTaskWorkspace(strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy): {
  readonly mode: ScheduledTaskWorkspaceMode;
  readonly branch: string;
} {
  switch (strategy.type) {
    case "root":
      return { mode: "existing-branch", branch: strategy.branch ?? "" };
    case "worktree":
      return { mode: "new-branch", branch: strategy.baseRef };
    case "existing_worktree":
      return { mode: "new-branch", branch: "" };
  }
}

/** The strategy a task editor saves. An existing branch that wasn't picked stays the default one. */
export function scheduledTaskWorkspaceStrategy(input: {
  readonly mode: ScheduledTaskWorkspaceMode;
  readonly branch: string;
  /** What `scheduledTaskBranch` makes of `branch`: a new branch can't leave its base out. */
  readonly resolvedBranch: string;
}): OrchestrationV2ThreadLaunchWorkspaceStrategy {
  if (input.mode === "new-branch") {
    return { type: "worktree", baseRef: input.resolvedBranch, isolation: "vm" };
  }
  const branch = trimAsciiWhitespace(input.branch);
  return { type: "root", ...(branch ? { branch } : {}), isolation: "vm" };
}
