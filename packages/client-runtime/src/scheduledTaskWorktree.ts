import {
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

/** A task editor's workspace choice: a new worktree in a VM, or the project's checkout in one. */
export type ScheduledTaskWorkspaceMode = "vm" | "vm-checkout";

/** A task from before every run was a VM can still name a host checkout, which no longer runs. */
export function scheduledTaskWorkspaceMode(
  strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
): ScheduledTaskWorkspaceMode {
  return strategy.type === "root" ? "vm-checkout" : "vm";
}

/** The strategy a task editor saves. */
export function scheduledTaskWorkspaceStrategy(input: {
  readonly mode: ScheduledTaskWorkspaceMode;
  /** Already resolved, as by `scheduledTaskWorktreeBaseRef`. */
  readonly baseRef: string;
  readonly startFromOrigin: boolean;
}): OrchestrationV2ThreadLaunchWorkspaceStrategy {
  if (input.mode === "vm-checkout") return { type: "root", isolation: "vm" };
  return {
    type: "worktree",
    baseRef: input.baseRef,
    startFromOrigin: input.startFromOrigin,
    isolation: "vm",
  };
}
