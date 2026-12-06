import {
  isVmWorkspaceStrategy,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  trimAsciiWhitespace,
  type VcsRef,
} from "@t3tools/contracts";

/** An empty base is automatic: the project's default branch, else `main` or `master`. */
export function scheduledTaskWorktreeBaseRef(
  baseRef: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(baseRef);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  return "main";
}

/** A task editor's workspace choice. `vm` is a new worktree with `isolation: "vm"`. */
export type ScheduledTaskWorkspaceMode = "worktree" | "vm" | "root" | "existing_worktree";

export function scheduledTaskWorkspaceMode(
  strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
): ScheduledTaskWorkspaceMode {
  return isVmWorkspaceStrategy(strategy) ? "vm" : strategy.type;
}

/** The strategy a task editor saves. A VM task stays one; it never falls back to the host. */
export function scheduledTaskWorkspaceStrategy(input: {
  readonly mode: ScheduledTaskWorkspaceMode;
  /** Already resolved, as by `scheduledTaskWorktreeBaseRef`. */
  readonly baseRef: string;
  readonly startFromOrigin: boolean;
  readonly worktreePath: string;
}): OrchestrationV2ThreadLaunchWorkspaceStrategy {
  switch (input.mode) {
    case "root":
      return { type: "root" };
    case "existing_worktree":
      return { type: "existing_worktree", worktreePath: input.worktreePath.trim() };
    case "worktree":
    case "vm":
      return {
        type: "worktree",
        baseRef: input.baseRef,
        startFromOrigin: input.startFromOrigin,
        ...(input.mode === "vm" ? { isolation: "vm" as const } : {}),
      };
  }
}
