import { T, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionDiagnosis,
  connectionDiagnosisText,
  presentConnectionDiagnosis,
  type EnvironmentPresentation,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import Constants from "expo-constants";
import { NetworkStateType, useNetworkState } from "expo-network";
import { AsyncResult } from "effect/reactivity";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

const HOP_MARK = { ok: "✓", failed: "✕", unchecked: "–" } as const;

/** Same model as the web Settings row; null while connected, off, or not failed. */
export function useConnectionDiagnosis(
  environmentId: EnvironmentId,
  presentation: EnvironmentPresentation | null,
) {
  const messages = useMessages();
  const networkType = useNetworkState().type;
  const state = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  if (presentation === null || !presentation.entry.enabled) return { diagnosis: null, state };
  const phase = presentation.connection.phase;
  if (phase === "connected" || phase === "unsupported") return { diagnosis: null, state };
  const diagnosis = presentConnectionDiagnosis(
    {
      hostLabel: presentation.entry.target.label,
      state,
      clientVersion: Constants.expoConfig?.version,
      serverVersion: presentation.serverConfig?.environment.serverVersion,
      networkType: networkType === NetworkStateType.CELLULAR ? "cellular" : undefined,
    },
    messages,
  );
  return { diagnosis, state };
}

/** The environment removed this device, or this device lost its keys: only a new pairing helps. */
export function needsEncryptedPairing(state: SupervisorConnectionState): boolean {
  const cause = state.lastFailure?.failureCause;
  return cause === "rtc_revoked" || cause === "rtc_keys_missing";
}

export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
  /** Both are offered together, when the environment needs a new encrypted pairing. */
  readonly onPairAgain?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { diagnosis } = props;
  return (
    <View className="gap-3">
      <View className="gap-0.5">
        {diagnosis.hops.map((hop) => (
          <Text
            key={hop.hop}
            className={cn(
              "text-sm",
              hop.result === "failed" ? "text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {hop.result === "failed"
              ? gt`${{ mark: HOP_MARK[hop.result] }}  ${{ hop: hop.label }} · Failed`
              : hop.result === "unchecked"
                ? gt`${{ mark: HOP_MARK[hop.result] }}  ${{ hop: hop.label }} · Not checked`
                : `${HOP_MARK[hop.result]}  ${hop.label}`}
          </Text>
        ))}
      </View>
      <View className="gap-0.5">
        <Text className="text-sm font-t3-bold text-foreground">
          <T>What to try</T>
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} className="text-sm text-foreground-muted">
            {`${index + 1}. ${step}`}
          </Text>
        ))}
      </View>
      <Text selectable className="font-mono text-xs text-foreground-muted">
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      {props.onPairAgain ? (
        <Button
          label={gt`Pair again`}
          tone="primary"
          icon="qrcode.viewfinder"
          onPress={props.onPairAgain}
        />
      ) : null}
      {props.onRemove ? (
        <Button
          label={gt`Remove from this device`}
          tone="danger"
          icon="trash"
          onPress={props.onRemove}
        />
      ) : null}
      <Button
        label={gt`Copy diagnostics`}
        icon="doc.on.doc"
        onPress={() => {
          copyTextWithHaptic(connectionDiagnosisText(props.hostLabel, diagnosis), {
            target: "connection-diagnostics",
          });
        }}
      />
    </View>
  );
}
