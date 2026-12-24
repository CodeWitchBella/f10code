import { AgentsUnavailableRowText } from "../../ui/AgentsUnavailableNotice.tsx";
import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  connectionDiagnosisText,
  type ConnectionDiagnosis,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation,
  hasSavedBearerRoute,
  hostFreezeNotice,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import {
  environmentCatalog,
  environmentPresentations,
  updateBearerConnection,
} from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { Switch } from "./controls.tsx";
import {
  connectionDiagnosis,
  connectionState,
  environmentStatusText,
  phaseColor,
} from "./environmentStatus.ts";

export const MACHINE_SYMBOLS: Record<EnvironmentMachineKind, string> = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
};

export function StatusDot(props: {
  readonly phase: EnvironmentConnectionPhase;
  readonly size?: number;
}) {
  const theme = useTheme();
  const size = props.size ?? 8;
  return (
    <View
      layout={{ width: size, height: size }}
      style={{ background: phaseColor(theme, props.phase), cornerRadius: size / 2 }}
    />
  );
}

/** apps/mobile's useRetryEnvironment: a retry does nothing while the environment is switched off. */
export function reconnectEnvironment(environmentId: EnvironmentId): void {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  void (entry?.enabled === false
    ? runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId,
        enabled: true,
      })
    : runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId));
}

export function setEnvironmentEnabled(environmentId: EnvironmentId, enabled: boolean): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, { environmentId, enabled });
}

export function setEnvironmentPinned(environmentId: EnvironmentId, pinned: boolean): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.setPinned, { environmentId, pinned });
}

/** apps/mobile's onRemoveEnvironmentPress: confirms, and resolves whether it removed. */
export async function removeEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (presentation === null) return false;
  const name = presentation.entry.target.label;
  const choice = await showAlert(
    mNow(msg("Remove from this device?")),
    mNow(
      msg`Forget ${{ name }} and its cached threads on this device. Switch it off instead to keep it saved.`,
    ),
    [
      { title: mNow(msg("Cancel")), style: "cancel" },
      { title: mNow(msg("Remove")), style: "destructive" },
    ],
  );
  if (choice !== 1) return false;
  const result = await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId);
  return result._tag === "Success";
}

/** apps/mobile's ConnectionDiagnosisDetails: the hops, what to try, the facts and copy. */
export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { diagnosis } = props;
  const mark = {
    ok: "checkmark.circle",
    failed: "xmark.circle",
    unchecked: "circle.dashed",
  } as const;
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ gap: 2 }}>
        {diagnosis.hops.map((hop) => {
          const color = hop.result === "failed" ? theme.danger : theme.muted;
          return (
            <View key={hop.hop} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={mark[hop.result]} size={14} color={color} />
              <Text fontSize={14} color={color} layout={{ flexShrink: 1 }}>
                {hop.result === "failed"
                  ? m(msg`${{ hop: hop.label }} · Failed`)
                  : hop.result === "unchecked"
                    ? m(msg`${{ hop: hop.label }} · Not checked`)
                    : hop.label}
              </Text>
            </View>
          );
        })}
      </View>
      <View layout={{ gap: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("What to try"))}
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} fontSize={14} color={theme.muted} numberOfLines={0}>
            {`${index + 1}. ${step}`}
          </Text>
        ))}
      </View>
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      <PillButton
        icon="doc.on.doc"
        title={m(msg("Copy diagnostics"))}
        tone="secondary"
        onPress={() => copyText(connectionDiagnosisText(props.hostLabel, diagnosis))}
      />
    </View>
  );
}

function PillButton(props: {
  readonly icon?: string;
  readonly title: string;
  readonly tone: "primary" | "secondary";
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const primary = props.tone === "primary";
  const color = primary ? theme.primaryForeground : theme.secondaryButtonForeground;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        minHeight: 42,
        flexDirection: "row",
        gap: 6,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 14,
        paddingRight: 14,
      }}
      style={{ background: primary ? theme.primary : theme.secondaryButton, cornerRadius: 14 }}
    >
      {props.icon === undefined ? null : <Icon name={props.icon} size={14} color={color} />}
      <Text fontSize={15} fontWeight="semibold" color={color}>
        {props.title}
      </Text>
    </Pressable>
  );
}

function SquareButton(props: {
  readonly icon: string;
  readonly tone: "neutral" | "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const danger = props.tone === "danger";
  const disabled = props.disabled === true;
  return (
    <Pressable
      onPress={disabled ? () => undefined : props.onPress}
      layout={{
        width: 42,
        height: 42,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: danger ? theme.dangerBackground : theme.groupedCard,
        borderColor: danger ? theme.dangerBorder : theme.inputBorder,
        cornerRadius: 14,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <Icon name={props.icon} size={14} color={danger ? theme.danger : theme.iconMuted} />
    </Pressable>
  );
}

function FormField(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} color={theme.secondary}>
        {props.label}
      </Text>
      <View
        layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
        style={{ background: theme.screen, borderColor: theme.inputBorder, cornerRadius: 12 }}
      >
        <TextInput
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          onTextChanged={(change) => props.onChange(change.text)}
          layout={{ height: 42 }}
        />
      </View>
    </View>
  );
}

function useConnectionStatus(presentation: EnvironmentPresentation) {
  const environmentId = presentation.entry.target.environmentId;
  const m = useMessages();
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(environmentId)));
  const phase = presentation.connection.phase;
  const unsupported = phase === "unsupported";
  const enabled = presentation.entry.enabled && !unsupported;
  return {
    unsupported,
    enabled,
    diagnosis: connectionDiagnosis(presentation, state, m),
    canRetry: hasSavedBearerRoute(presentation.entry),
    dotPhase: enabled || unsupported ? phase : ("available" as const),
  };
}

/**
 * apps/mobile's ConnectionEnvironmentRow: status, the enable switch, and (expanded) the
 * diagnosis, label and URL fields, Save, Reconnect and Remove. With `opensDetails` the row opens
 * the environment's page instead of expanding.
 */
export function ConnectionEnvironmentRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly expanded: boolean;
  readonly opensDetails?: boolean;
  readonly onToggle: () => void;
  readonly onRemoved?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { presentation } = props;
  const entry = presentation.entry;
  const environmentId = entry.target.environmentId;
  const label = entry.target.label;
  const displayUrl = connectionCatalogDisplayUrl(entry) ?? "";
  const [urlInput, setUrlInput] = useState(displayUrl);
  const status = useConnectionStatus(presentation);
  const connection = presentation.connection;
  const statusLabel =
    !entry.enabled && !status.unsupported
      ? m(msg({ context: "environment is switched off" })`Off`)
      : environmentStatusText(connection, m);
  const traceId = status.enabled ? connection.traceId : null;
  const failed = status.enabled && connection.error !== null;
  const freeze = status.enabled
    ? hostFreezeNotice(label, presentation.serverConfig?.lastEventLoopStall, m)
    : null;
  const machine = resolveEnvironmentMachineKind(presentation.serverConfig);

  const save = async () => {
    const result = await runAtomCommand(appAtomRegistry, updateBearerConnection, {
      environmentId,
      httpBaseUrl: urlInput.trim(),
    });
    if (result._tag === "Success") {
      props.onToggle();
      return;
    }
    const error = squashAtomCommandFailure(result);
    void showAlert(
      mNow(msg("Could not update environment")),
      error instanceof Error
        ? (errorDisplayMessage(error, mNow) ?? error.message)
        : mNow(msg("The environment could not be updated.")),
    );
  };

  return (
    <View style={{ background: theme.groupedCard }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 16,
          paddingRight: props.opensDetails ? 16 : 4,
          paddingTop: 14,
          paddingBottom: 14,
        }}
      >
        <Pressable onPress={props.onToggle} layout={{ flex: 1, gap: 2 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusDot phase={status.dotPhase} />
            <Icon name={MACHINE_SYMBOLS[machine]} size={14} color={theme.secondary} />
            <Text
              fontSize={16}
              fontWeight="bold"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flexShrink: 1 }}
            >
              {label}
            </Text>
          </View>
          {displayUrl.trim() !== "" ? (
            <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="core-text">
              {displayUrl}
            </Text>
          ) : null}
          {status.diagnosis !== null ? (
            <>
              <Text fontSize={12} color={theme.danger} numberOfLines={0}>
                {status.diagnosis.headline}
              </Text>
              {status.diagnosis.retryAttempt !== null ? (
                <Text fontSize={12} color={theme.secondary}>
                  {m(msg`Retrying · attempt ${{ attempt: status.diagnosis.retryAttempt }}`)}
                </Text>
              ) : null}
            </>
          ) : statusLabel !== "" ? (
            <Text
              fontSize={12}
              color={failed ? theme.danger : theme.secondary}
              {...(props.expanded ? { numberOfLines: 0 } : { numberOfLines: 1 })}
            >
              {traceId === null ? statusLabel : `${statusLabel} ${m(msg("Trace ID:"))} ${traceId}`}
            </Text>
          ) : null}
          {status.enabled && connection.phase === "connected" ? (
            <AgentsUnavailableRowText config={presentation.serverConfig} label={label} />
          ) : null}
          {freeze === null ? null : (
            <Text
              fontSize={12}
              color={theme.warningForeground}
              {...(props.expanded ? { numberOfLines: 0 } : { numberOfLines: 1 })}
            >
              {`${freeze.title}. ${freeze.description}`}
            </Text>
          )}
        </Pressable>
        <Pressable
          onPress={() => setEnvironmentPinned(environmentId, entry.pinned !== true)}
          layout={{ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name="pin"
            size={15}
            color={entry.pinned === true ? theme.foreground : theme.iconMuted}
          />
        </Pressable>
        {props.opensDetails ? (
          <View
            layout={{ width: 1, height: 24 }}
            style={{ background: theme.iconMuted, opacity: 0.6 }}
          />
        ) : null}
        <Switch
          value={status.enabled}
          disabled={status.unsupported && !status.canRetry}
          onChange={(next) => setEnvironmentEnabled(environmentId, next)}
        />
        {!props.opensDetails ? (
          <Pressable
            onPress={props.onToggle}
            layout={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon
              name={props.expanded ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.iconMuted}
            />
          </Pressable>
        ) : null}
      </View>

      {props.expanded ? (
        <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
          {status.diagnosis === null ? null : (
            <ConnectionDiagnosisDetails hostLabel={label} diagnosis={status.diagnosis} />
          )}
          {traceId === null || status.diagnosis !== null ? null : (
            <PillButton
              icon="doc.on.doc"
              title={m(msg("Copy trace ID"))}
              tone="secondary"
              onPress={() => copyText(traceId)}
            />
          )}
          <FormField
            label="URL"
            placeholder="192.168.1.100:8080"
            defaultValue={displayUrl}
            onChange={setUrlInput}
          />
          <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable
              onPress={() => void save()}
              layout={{
                flex: 1,
                minHeight: 42,
                flexDirection: "row",
                gap: 6,
                alignItems: "center",
                justifyContent: "center",
              }}
              style={{ background: theme.primary, cornerRadius: 14 }}
            >
              <Icon name="checkmark" size={13} color={theme.primaryForeground} />
              <Text fontSize={12} fontWeight="bold" color={theme.primaryForeground}>
                {m(msg("Save")).toLocaleUpperCase()}
              </Text>
            </Pressable>
            <SquareButton
              icon="arrow.clockwise"
              tone="neutral"
              disabled={!status.enabled}
              onPress={() => reconnectEnvironment(environmentId)}
            />
            <SquareButton
              icon="trash"
              tone="danger"
              onPress={() =>
                void removeEnvironment(environmentId).then((removed) => {
                  if (removed) props.onRemoved?.();
                })
              }
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
