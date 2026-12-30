import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

/**
 * Cards whose agent waits for the answer within its run, unlike a link card's. The shell's query for
 * waiting cards lists the same types.
 */
export const WAITING_RUN_CARD_TYPES = ["secret_request", "vm_task_limit_request"] as const;
type WaitingRunCard = Extract<
  OrchestrationV2TurnItem,
  { readonly type: (typeof WAITING_RUN_CARD_TYPES)[number] }
>;

export const isWaitingRunCard = (item: OrchestrationV2TurnItem): item is WaitingRunCard =>
  item.type === "secret_request" || item.type === "vm_task_limit_request";

export const runCardStatus = (item: WaitingRunCard) =>
  item.type === "secret_request" ? item.secretStatus : item.limitStatus;

/** The card as it ends with its run, or when the user writes instead of answering. */
export const cancelledRunCard = (item: WaitingRunCard, now: DateTime.Utc): WaitingRunCard => ({
  ...item,
  ...(item.type === "secret_request"
    ? { secretStatus: "cancelled" as const }
    : { limitStatus: "cancelled" as const }),
  status: "cancelled",
  completedAt: now,
  updatedAt: now,
});
