import {
  isAtomCommandInterrupted,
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
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { type ColorValue, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export function VmTaskLimitRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "vm_task_limit_request") return null;
  const display = vmTaskLimitRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingVmTaskLimitForm environmentId={props.environmentId} item={item} />;
  }
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView
        name={
          display.kind === "pending-elsewhere"
            ? { ios: "lock", android: "lock" }
            : display.outcome === "allowed"
              ? "checkmark"
              : "minus"
        }
        size={13}
        tintColor={props.iconColor}
        type="monochrome"
      />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={3}>
        {vmTaskLimitRequestLabel(m)} · {display.label}
      </Text>
    </View>
  );
}

function PendingVmTaskLimitForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VmTaskLimitRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const answer = useAtomCommand(orchestrationEnvironment.answerVmTaskLimitRequest, {
    reportFailure: false,
  });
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
  const text = "font-sans text-sm leading-5 text-foreground-muted";

  const send = async (input: VmTaskLimitAnswerInput | null) => {
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input });
    inFlight.current = false;
    setSubmitting(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(vmTaskLimitFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <Text className="font-t3-bold text-base text-foreground">{card.title}</Text>
      {card.limits.map(({ limit, name, detail }) => {
        const entry = entries[limit] ?? { value: null, unlimited: false };
        return (
          <View key={limit} className="gap-2">
            <View>
              <Text className="font-t3-medium text-sm text-foreground">{name}</Text>
              <Text className="font-sans text-xs text-foreground-muted">{detail}</Text>
            </View>
            {canAnswer ? (
              <>
                {entry.unlimited ? null : (
                  <TextInput
                    accessibilityLabel={name}
                    accessibilityHint={detail}
                    keyboardType="number-pad"
                    defaultValue={entry.value === null ? "" : String(entry.value)}
                    onChangeText={(next) =>
                      setEntries((all) => ({
                        ...all,
                        [limit]: { ...entry, value: parseVmTaskLimit(next) },
                      }))
                    }
                    editable={!submitting}
                    returnKeyType="done"
                  />
                )}
                <View className="min-h-11 flex-row items-center justify-between gap-3">
                  <Text className="flex-1 font-sans text-sm text-foreground">{card.noLimit}</Text>
                  <ThemedSwitch
                    accessibilityLabel={gt`${{ limit: name }}: no limit`}
                    disabled={submitting}
                    value={entry.unlimited}
                    onValueChange={(unlimited) =>
                      setEntries((all) => ({ ...all, [limit]: { ...entry, unlimited } }))
                    }
                  />
                </View>
              </>
            ) : null}
          </View>
        );
      })}
      <Text className={text}>{card.consequences}</Text>
      {card.reason === null ? null : (
        <View className="gap-1">
          <Text className="font-sans text-xs text-foreground-muted">{card.reasonLabel}</Text>
          <View className="border-l-2 border-border ps-3">
            <Text selectable className={text}>
              {card.reason}
            </Text>
          </View>
        </View>
      )}
      {denied ? <Text className={text}>{card.notPermitted}</Text> : null}
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      {canAnswer ? (
        <>
          <Button
            label={card.allow}
            tone="primary"
            fullWidth
            disabled={submitting || allowed === null}
            onPress={() => void send(allowed)}
          />
          <View className="items-end">
            <Button
              label={gt({ context: "verb, refuses the secret request" })`Decline`}
              tone="text"
              disabled={submitting}
              onPress={() => void send(vmTaskLimitAnswerInput(item, { type: "decline" }))}
            />
          </View>
        </>
      ) : null}
    </View>
  );
}
