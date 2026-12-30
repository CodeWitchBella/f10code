import { useAtomValue } from "@effect/atom-react";
import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { isInstalledFromPlay } from "../../native/androidInstaller";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { useDeadlinePassed } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { checkForApk, downloadApk, neededApkAtom } from "../updates/apk-updates";
import { openStorePage, storeUpdateAtom } from "../app-store/storeUpdate";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  runAppUpdateCheck,
  runningAppUpdateTrack,
} from "../updates/app-updates";
import { appUpdateTrackFrom, hasAppUpdateTracks } from "../updates/update-track";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
        {isAppUpdateCheckAvailable() ? <AppUpdateSections /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const storeUpdate = useAtomValue(storeUpdateAtom);
  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // The build number is set when an APK is built; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      {storeUpdate === null ? null : (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Update available`}
          onPress={openStorePage}
        />
      )}
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
      <View className="flex-row items-center gap-4 p-4">
        <SymbolView
          name="info.circle"
          size={22}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="regular"
        />
        <Text className="flex-1 text-lg text-foreground">
          <T>Version</T>
        </Text>
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
      </View>
    </SettingsSection>
  );
}

function AppUpdateSections() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const updateInFlight = useRef(false);
  const apk = useAtomValue(neededApkAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const hasTracks = hasAppUpdateTracks();
  const track = AsyncResult.isSuccess(preferences) ? appUpdateTrackFrom(preferences.value) : null;
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    setCheckState({ state: "checking", settledUntil: null });
    const outcome: { failure: string | null; state: AppUpdateCheckState } = {
      failure: null,
      state: "idle",
    };
    const apkCheck = hasTracks ? settlePromise(checkForApk) : null;
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => {
          outcome.failure = message;
        },
        onStateChange: (state) => {
          outcome.state = state;
          // The row settles once both checks have answered.
          if (state !== "idle" && state !== "current") setCheckState({ state, settledUntil: null });
        },
      }),
    );
    const apkResult = await apkCheck;
    if (apkResult?._tag === "Failure" && outcome.failure === null) {
      outcome.failure = gt`Could not check for updates.`;
    }
    const apkOffered = apkResult?._tag === "Success" && apkResult.value !== null;
    const upToDate = outcome.state === "current" && outcome.failure === null && !apkOffered;
    setCheckState({
      state: outcome.state === "current" && !upToDate ? "idle" : outcome.state,
      settledUntil: upToDate ? Date.now() + 3000 : null,
    });
    updateInFlight.current = false;
    if (outcome.failure !== null) Dialog.alert(gt`Update failed`, outcome.failure);
    else if (outcome.state === "reopen") {
      Dialog.alert(
        gt`Update ready`,
        gt`To finish updating, swipe the app away in your recent apps, then open it again.`,
      );
    }
  }

  async function switchTrack(next: ReleaseTrack) {
    const saved = await savePreferences({ appUpdateTrack: next });
    if (saved._tag === "Failure") return;
    // What was offered belongs to the other track.
    appAtomRegistry.set(neededApkAtom, null);
    await checkForUpdate();
  }

  function chooseTrack(next: ReleaseTrack) {
    if (next === track || updateInFlight.current) return;
    if (next === "nightly") {
      void switchTrack(next);
      return;
    }
    void Dialog.confirm({
      title: gt`Switch to Stable?`,
      message: gt`Stable gets each update about a week after Nightly, so this installs an older version. Until it catches up, it may not show drafts, queued messages or connections saved by the newer one.`,
      confirmText: gt({ context: "verb, change update track" })`Switch`,
      onConfirm: () => void switchTrack(next),
    });
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready" || updateState === "reopen"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Restarting…`
            : updateState === "current"
              ? gt`Up to date`
              : undefined;
  const trackLabels = {
    latest: gt({ context: "release track" })`Stable`,
    nightly: gt({ context: "release track" })`Nightly`,
  };
  const running = runningAppUpdateTrack();

  return (
    <>
      <SettingsSection
        title={gt`Updates`}
        footer={
          isInstalledFromPlay()
            ? gt`This checks for the updates the app downloads itself. Others come from Google Play.`
            : undefined
        }
      >
        <SettingsRow
          icon="arrow.clockwise"
          label={gt`Check for updates`}
          value={statusLabel}
          disabled={busy}
          onPress={() => void checkForUpdate()}
        />
        {apk === null ? null : (
          <ListActionRow
            icon="arrow.down.circle"
            label={gt`Download version ${{ version: apk.version }}`}
            description={gt`This update needs a new download. Android installs it over this app and keeps your data.`}
            onPress={() => void downloadApk(apk)}
          />
        )}
      </SettingsSection>
      {hasTracks ? (
        <SettingsSection
          title={gt`Update track`}
          footer={
            track === null || track === running || busy || updateState === "reopen"
              ? undefined
              : gt`This app still runs a ${{ running: trackLabels[running] }} version. It switches once it has downloaded an update from ${{ track: trackLabels[track] }}.`
          }
        >
          <ListChoiceRow
            label={trackLabels.latest}
            selected={track === "latest"}
            disabled={busy || track === null}
            onPress={() => chooseTrack("latest")}
          />
          <ListChoiceRow
            label={trackLabels.nightly}
            description={gt`Gets changes about a week before Stable and can break.`}
            selected={track === "nightly"}
            separated
            disabled={busy || track === null}
            onPress={() => chooseTrack("nightly")}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
