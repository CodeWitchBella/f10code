import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  parseVmTaskLimit,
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
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Switch } from "../../ui/Switch.tsx";
import {
  Card,
  RequestError,
  RequestField,
  RequestNote,
  RequestOutcome,
  RequestTitle,
} from "./RequestCards.tsx";

/** apps/mobile's VmTaskLimitRequestCard. */
export function VmTaskLimitRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "vm_task_limit_request") return null;
  const display = vmTaskLimitRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingVmTaskLimit environmentId={props.environmentId} item={item} />;
  }
  return (
    <RequestOutcome
      icon={
        display.kind === "pending-elsewhere"
          ? "lock"
          : display.outcome === "allowed"
            ? "checkmark"
            : "minus"
      }
      label={`${vmTaskLimitRequestLabel(m)} · ${display.label}`}
    />
  );
}

function PendingVmTaskLimit(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VmTaskLimitRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  // Only who manages providers may change what a VM gets; anyone may see that it asks.
  const canAnswer = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthProvidersManageScope);
  const [entries, setEntries] = useState<VmTaskLimitEntries>(() => vmTaskLimitEntries(item));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const card = vmTaskLimitCard(item, m);
  const allowed = vmTaskLimitAnswerInput(item, { type: "allow", entries });

  const send = async (input: VmTaskLimitAnswerInput | null) => {
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      orchestrationEnvironment.answerVmTaskLimitRequest,
      { environmentId: props.environmentId, input },
      { reportFailure: false },
    );
    inFlight.current = false;
    setSubmitting(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(vmTaskLimitFailureMessage(squashAtomCommandFailure(result), mNow));
    }
  };

  return (
    <Card>
      <RequestTitle title={card.title} />
      {card.limits.map(({ limit, name, detail }) => {
        const entry = entries[limit] ?? { value: null, unlimited: false };
        return (
          <View key={limit} layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
              {name}
            </Text>
            <RequestNote>{detail}</RequestNote>
            {canAnswer && !entry.unlimited ? (
              <RequestField
                placeholder={name}
                defaultValue={entry.value === null ? "" : String(entry.value)}
                editable={!submitting}
                onChange={(text) =>
                  setEntries((all) => ({
                    ...all,
                    [limit]: { ...entry, value: parseVmTaskLimit(text) },
                  }))
                }
              />
            ) : null}
            {canAnswer ? (
              <View layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }}>
                  {card.noLimit}
                </Text>
                <Switch
                  value={entry.unlimited}
                  disabled={submitting}
                  accessibilityTitle={card.noLimit}
                  onChange={(unlimited) =>
                    setEntries((all) => ({ ...all, [limit]: { ...entry, unlimited } }))
                  }
                />
              </View>
            ) : null}
          </View>
        );
      })}
      <RequestNote>{card.consequences}</RequestNote>
      {card.reason === null ? null : (
        <View layout={{ gap: 4 }}>
          <RequestNote>{card.reasonLabel}</RequestNote>
          <View layout={{ flexDirection: "row", gap: 10 }}>
            <View layout={{ width: 2 }} style={{ background: theme.border }} />
            <Text fontSize={14} lineHeight={20} color={theme.foreground} layout={{ flex: 1 }}>
              {card.reason}
            </Text>
          </View>
        </View>
      )}
      {denied ? <RequestNote>{card.notPermitted}</RequestNote> : null}
      <RequestError message={error} />
      {canAnswer ? (
        <>
          <Button
            label={card.allow}
            tone="primary"
            fullWidth
            disabled={submitting || allowed === null}
            onPress={() => void send(allowed)}
          />
          <View layout={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Button
              label={m(msg({ context: "verb, refuses the secret request" })`Decline`)}
              tone="text"
              compact
              disabled={submitting}
              onPress={() => void send(vmTaskLimitAnswerInput(item, { type: "decline" }))}
            />
          </View>
        </>
      ) : null}
    </Card>
  );
}
