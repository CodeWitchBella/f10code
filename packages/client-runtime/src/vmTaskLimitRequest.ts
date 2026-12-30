/** The card for a higher task limit that code in a VM asks for, and what VM access says of one. */
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { VmAccessView, VmRaisableTaskLimit, VmTaskLimit } from "@t3tools/contracts/vm";
import type { VmTaskLimitAnswerInput } from "@t3tools/contracts/vmTaskLimitRequest";
import { type M, mSource, msg } from "gt-i18n";

import { errorDisplayMessage } from "./errors/translatable.ts";

export type VmTaskLimitRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "vm_task_limit_request" }
>;

const LIMITS = ["running", "startsPerHour"] as const satisfies ReadonlyArray<VmRaisableTaskLimit>;
/** As the settings call them. */
const LIMIT_NAMES = {
  running: msg("Tasks at once"),
  startsPerHour: msg("Task starts per hour"),
} as const satisfies Record<VmRaisableTaskLimit, unknown>;
const NO_LIMIT = msg("No limit");

export const vmTaskLimitRequestLabel = (resolve: M = mSource) => resolve(msg("Higher task limit"));

/** Everything but `reason` is the app's own words and the server's numbers. Show it as a quote. */
export function vmTaskLimitCard(
  { limits, reason }: Pick<VmTaskLimitRequestItem, "limits" | "reason">,
  resolve: M = mSource,
) {
  return {
    title: resolve(msg("Code in this VM asks for a higher task limit")),
    limits: LIMITS.flatMap((limit) => {
      const wish = limits[limit];
      return wish === undefined
        ? []
        : [
            {
              limit,
              name: resolve(LIMIT_NAMES[limit]),
              current: wish.current,
              detail: resolve(
                msg`Now ${{ current: wish.current }}, asks for ${{ requested: wish.requested }}`,
              ),
            },
          ];
    }),
    noLimit: resolve(NO_LIMIT),
    consequences: resolve(
      msg(
        "It counts for all agents in this VM and in the VMs made for its tasks, until you end it in VM access or their threads are deleted. More tasks use more of your providers' usage. The other limits stay, also the number of VMs and their memory.",
      ),
    ),
    reasonLabel: resolve(msg("The agent's reason")),
    reason: reason === "" ? null : reason,
    allow: resolve(msg({ context: "verb, lets agents do more" })`Allow`),
    notPermitted: resolve(
      msg("This connection can't answer. That needs permission to manage providers."),
    ),
  };
}

/** What the user has entered for a limit. The number stays while no limit is chosen. */
export interface VmTaskLimitEntry {
  readonly value: number | null;
  readonly unlimited: boolean;
}
export type VmTaskLimitEntries = { readonly [limit in VmRaisableTaskLimit]?: VmTaskLimitEntry };

/** The agent's wish, to be changed. No limit is only ever the user's own choice. */
export const vmTaskLimitEntries = ({
  limits,
}: Pick<VmTaskLimitRequestItem, "limits">): VmTaskLimitEntries =>
  Object.fromEntries(
    LIMITS.flatMap((limit) => {
      const wish = limits[limit];
      return wish === undefined ? [] : [[limit, { value: wish.requested, unlimited: false }]];
    }),
  );

/** The number a text field holds, or null when it holds none that can be a limit. */
export function parseVmTaskLimit(text: string): number | null {
  const value = /^\d+$/u.test(text.trim()) ? Number(text) : 0;
  return value > 0 && Number.isSafeInteger(value) ? value : null;
}

/** Null while a field has no number, or while nothing entered is more than what holds. */
export function vmTaskLimitAnswerInput(
  item: Pick<VmTaskLimitRequestItem, "id" | "threadId" | "limits">,
  answer:
    | { readonly type: "allow"; readonly entries: VmTaskLimitEntries }
    | { readonly type: "decline" },
): VmTaskLimitAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type === "decline") return { ...base, answer };
  const allowed: { [limit in VmRaisableTaskLimit]?: VmTaskLimit } = {};
  for (const limit of LIMITS) {
    const wish = item.limits[limit];
    if (wish === undefined) continue;
    const entry = answer.entries[limit];
    if (entry?.unlimited === true) allowed[limit] = "unlimited";
    else if (entry?.value == null) return null;
    else if (entry.value > wish.current) allowed[limit] = entry.value;
  }
  return Object.keys(allowed).length === 0
    ? null
    : { ...base, answer: { type: "allow", ...allowed } };
}

const limitText = (value: VmTaskLimit, resolve: M) =>
  value === "unlimited" ? resolve(NO_LIMIT) : String(value);

export type VmTaskLimitRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "allowed" | "declined" | "ended";
      readonly label: string;
    };

/** `visibility` is the projected row's: a request in a fork can only be answered where it was asked. */
export function vmTaskLimitRequestDisplay(
  item: Pick<VmTaskLimitRequestItem, "limitStatus" | "allowed">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): VmTaskLimitRequestDisplay {
  switch (item.limitStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "allowed":
      return {
        kind: "answered",
        outcome: "allowed",
        label: [
          resolve(msg({ context: "the user allowed the request" })`Allowed`),
          ...LIMITS.flatMap((limit) => {
            const value = item.allowed?.[limit];
            return value === undefined
              ? []
              : [`${resolve(LIMIT_NAMES[limit])}: ${limitText(value, resolve)}`];
          }),
        ].join(" · "),
      };
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}

const USER_FACING_FAILURE_TAGS = new Set([
  "VmTaskLimitRequestError",
  "EnvironmentAuthorizationError",
]);

export function vmTaskLimitFailureMessage(failure: unknown, resolve: M = mSource): string {
  if (
    failure instanceof Error &&
    "_tag" in failure &&
    USER_FACING_FAILURE_TAGS.has(String(failure._tag))
  ) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not answer the request. Try again."));
}

/** The task limits the user raised for a VM, each with how to end that. */
export const vmTaskRaiseRows = (view: Pick<VmAccessView, "taskRaise">, resolve: M = mSource) =>
  (view.taskRaise ?? []).map(({ limit, value, setting }) => {
    const name = resolve(LIMIT_NAMES[limit]);
    return {
      limit,
      name,
      value: limitText(value, resolve),
      detail: resolve(
        msg`Raised for this VM and the VMs made for its tasks. The project allows ${{ setting }}.`,
      ),
      end: resolve(msg`End the raised limit for ${{ name }}`),
    };
  });
