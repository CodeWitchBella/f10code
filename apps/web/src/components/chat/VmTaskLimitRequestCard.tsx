import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type VmTaskLimitEntries,
  vmTaskLimitAnswerInput,
  vmTaskLimitCard,
  vmTaskLimitEntries,
  vmTaskLimitFailureMessage,
  vmTaskLimitRequestDisplay,
  type VmTaskLimitRequestItem,
  vmTaskLimitRequestLabel,
} from "@t3tools/client-runtime/vm-task-limit-request";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { VmTaskLimitAnswerInput } from "@t3tools/contracts/vmTaskLimitRequest";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ListChecksIcon, LockIcon, MinusIcon } from "lucide-react";
import { useId, useState } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { WorkLogRow } from "./WorkLog";

export function VmTaskLimitRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VmTaskLimitRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = vmTaskLimitRequestDisplay(item, props.visibility, messages);
  if (display.kind === "pending") {
    return <PendingVmTaskLimitForm environmentId={props.environmentId} item={item} />;
  }
  const Icon =
    display.kind === "pending-elsewhere"
      ? LockIcon
      : display.outcome === "allowed"
        ? CheckIcon
        : MinusIcon;
  return (
    <WorkLogRow
      data-v2-item-type={item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      wrapLabel
      label={
        <>
          {vmTaskLimitRequestLabel(messages)} · {display.label}
        </>
      }
    />
  );
}

function PendingVmTaskLimitForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VmTaskLimitRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const answer = useAtomCommand(orchestrationEnvironment.answerVmTaskLimitRequest, {
    reportFailure: false,
  });
  // Only who manages providers may change what a VM gets; anyone may see that it asks.
  const canAnswer = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthProvidersManageScope);
  const [entries, setEntries] = useState<VmTaskLimitEntries>(() => vmTaskLimitEntries(item));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const card = vmTaskLimitCard(item, messages);
  const allowed = vmTaskLimitAnswerInput(item, { type: "allow", entries });

  const send = async (input: VmTaskLimitAnswerInput | null) => {
    if (input === null || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input });
    setSubmitting(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(vmTaskLimitFailureMessage(squashAtomCommandFailure(result), messages));
    }
  };

  return (
    <form
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
      aria-labelledby={`${formId}-title`}
      onSubmit={(event) => {
        event.preventDefault();
        void send(allowed);
      }}
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
        <ListChecksIcon aria-hidden className="size-4 shrink-0 text-warning" />
        <p id={`${formId}-title`} className="flex-1 truncate text-sm font-medium text-foreground">
          {card.title}
        </p>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        {card.limits.map(({ limit, name, detail, current }) => {
          const entry = entries[limit] ?? { value: null, unlimited: false };
          const id = `${formId}-${limit}`;
          return (
            <div key={limit} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-1">
              <div className="min-w-40 flex-1">
                <p className="text-sm text-foreground">{name}</p>
                <p id={`${id}-detail`} className="text-xs text-muted-foreground">
                  {detail}
                </p>
              </div>
              {canAnswer ? (
                <div className="flex items-center gap-3">
                  <label className="flex min-h-7 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      checked={entry.unlimited}
                      disabled={submitting}
                      aria-label={gt`${{ limit: name }}: no limit`}
                      onCheckedChange={(unlimited) =>
                        setEntries((all) => ({ ...all, [limit]: { ...entry, unlimited } }))
                      }
                    />
                    {card.noLimit}
                  </label>
                  <NumberField
                    size="sm"
                    className="w-32"
                    // The field reports a lower number as this one while it still shows what was
                    // typed. The current limit raises nothing, so that never grants more than it shows.
                    min={current}
                    step={1}
                    value={entry.value}
                    disabled={submitting || entry.unlimited}
                    onValueChange={(value) =>
                      setEntries((all) => ({ ...all, [limit]: { ...entry, value } }))
                    }
                  >
                    <NumberFieldGroup>
                      <NumberFieldDecrement aria-label={gt`Decrease ${{ limit: name }}`} />
                      <NumberFieldInput aria-label={name} aria-describedby={`${id}-detail`} />
                      <NumberFieldIncrement aria-label={gt`Increase ${{ limit: name }}`} />
                    </NumberFieldGroup>
                  </NumberField>
                </div>
              ) : null}
            </div>
          );
        })}
        <p className="px-1 text-sm text-muted-foreground">{card.consequences}</p>
        {card.reason === null ? null : (
          <figure className="flex min-w-0 flex-col gap-0.5 px-1 text-sm text-muted-foreground">
            <figcaption className="text-xs">{card.reasonLabel}</figcaption>
            <blockquote dir="auto" className="border-s-2 border-border ps-2.5 wrap-anywhere">
              {card.reason}
            </blockquote>
          </figure>
        )}
        {denied ? <p className="px-1 text-sm text-muted-foreground">{card.notPermitted}</p> : null}
        {canAnswer ? (
          <div className="flex flex-wrap items-center justify-end gap-1">
            <Button type="submit" disabled={submitting || allowed === null}>
              {card.allow}
            </Button>
            <Button
              type="button"
              variant="ghost-muted"
              disabled={submitting}
              onClick={() => void send(vmTaskLimitAnswerInput(item, { type: "decline" }))}
            >
              <T>Decline</T>
            </Button>
          </div>
        ) : null}
        {error === null ? null : (
          <p role="alert" className="px-1 text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}
