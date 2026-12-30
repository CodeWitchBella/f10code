import type { OrchestratorMcpVmRequestTaskLimitResult } from "@t3tools/contracts/orchestratorMcp";
import type { VmTaskLimit } from "@t3tools/contracts/vm";
import type { VmTaskLimits } from "@t3tools/shared/vmAccess";

const wire = (limit: number): VmTaskLimit => (Number.isFinite(limit) ? limit : "unlimited");

const NOTES = {
  allowed:
    "These limits hold now, for all tasks of this VM and of VMs you start. The user may have allowed another number than you asked for, so plan by these. The number and memory of VMs keep their own limits.",
  already_allowed: "Nobody was asked: your plan fits the limits that hold now. Start the tasks.",
  declined:
    "The user said no. Don't ask again until they write. Plan within these limits: start fewer tasks, or do the work here.",
  cancelled:
    "The card closed without an answer, because the user wrote or the turn ended. Follow what the user wrote; ask again only if it is still needed.",
  timed_out: "No answer in time. Don't ask in chat; plan within these limits.",
} as const satisfies Record<OrchestratorMcpVmRequestTaskLimitResult["status"], string>;

/** What the agent hears about a higher task limit it asked for. */
export const vmTaskLimitAnswer = (
  status: OrchestratorMcpVmRequestTaskLimitResult["status"],
  limits: VmTaskLimits,
): OrchestratorMcpVmRequestTaskLimitResult => ({
  status,
  running: wire(limits.running),
  startsPerHour: wire(limits.startsPerHour),
  note: NOTES[status],
});
