import * as Schema from "effect/Schema";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";
import { VmTaskLimit } from "./vm.ts";

/** Raises what the card asks about. A limit left out, or not above what holds now, stays. */
export const VmTaskLimitAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("allow"),
      running: Schema.optionalKey(VmTaskLimit),
      startsPerHour: Schema.optionalKey(VmTaskLimit),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
  ]),
});
export type VmTaskLimitAnswerInput = typeof VmTaskLimitAnswerInput.Type;

const FAILURE_MESSAGES = {
  load_failed: "Could not load the request.",
  not_found: "This request no longer exists.",
  already_answered: "This request was already answered.",
  agent_stopped: "The agent that asked has stopped.",
  not_raised: "That allows no more than the limits already do.",
  store_failed: "Could not raise the limit.",
  record_failed: "Could not update the request, so the limit stays as it was.",
} as const;

export class VmTaskLimitRequestError extends Schema.TaggedError<VmTaskLimitRequestError>()(
  "VmTaskLimitRequestError",
  {
    reason: Schema.Literals(Object.keys(FAILURE_MESSAGES) as Array<keyof typeof FAILURE_MESSAGES>),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return FAILURE_MESSAGES[this.reason];
  }
}
