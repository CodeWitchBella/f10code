import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import * as Updates from "expo-updates";
// Metro namespace imports evaluate unrelated React Native getters, including unavailable native modules.
import { AppState } from "react-native";
import { type M, getMessages, msg } from "gt-react-native";

import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  reportAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

export type AppUpdateCheckState =
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "restarting"
  /** Installs once the user closes and opens the app, which can't restart itself. */
  | "reopen"
  | "current";

export interface AppUpdateClient {
  readonly isEnabled: boolean;
  /** The `expo-channel-name` header as this JS launched; a later override doesn't change it. */
  readonly channel: string | null;
  /** Set when no downloaded or embedded update matched the header, so the APK's own JS runs. */
  readonly isEmergencyLaunch: boolean;
  readonly setUpdateRequestHeadersOverride: (headers: Record<string, string> | null) => void;
  readonly checkForUpdateAsync: () => Promise<{
    readonly isAvailable: boolean;
    readonly isRollBackToEmbedded: boolean;
  }>;
  readonly fetchUpdateAsync: () => Promise<{
    readonly isNew: boolean;
    readonly isRollBackToEmbedded: boolean;
  }>;
  readonly reloadAsync: () => Promise<void>;
}

export interface AppUpdateEnvironment {
  /** The track the user chose, or null where the app has no tracks. */
  readonly loadTrack: () => Promise<ReleaseTrack | null>;
  readonly confirmInstallNow: () => Promise<boolean>;
  readonly flushPendingWrites: () => Promise<void>;
  /** Re-check background state after flushing; exclude app-initiated handoffs such as image pickers. */
  readonly isSafeToRestartInBackground: () => Promise<boolean>;
  /** includeCurrent covers module-load backgrounding; omit after failure to prevent tight same-session retries. */
  readonly onNextBackground: (apply: () => void, includeCurrent: boolean) => void;
  readonly onForegroundStay: (apply: () => void) => void;
}

export interface AppUpdateDeferral {
  pendingInstall: boolean;
  installInProgress: boolean;
  /** The track updates are requested from now, once it differs from the one at launch. */
  requestedTrack: ReleaseTrack | null;
}

export function createAppUpdateDeferral(): AppUpdateDeferral {
  return { pendingInstall: false, installInProgress: false, requestedTrack: null };
}

const appUpdateDeferral = createAppUpdateDeferral();

interface AppUpdateCheckOptions {
  readonly applyMode?: "background" | "immediate";
  readonly client?: AppUpdateClient;
  readonly deferral?: AppUpdateDeferral;
  readonly environment?: AppUpdateEnvironment;
  readonly onFailure?: (message: string) => void;
  readonly onStateChange?: (state: AppUpdateCheckState) => void;
}

interface AppUpdateCheckProgress {
  failure: string | undefined;
  state: AppUpdateCheckState | undefined;
}

interface AppUpdateCheckInFlight {
  readonly failureListeners: Set<NonNullable<AppUpdateCheckOptions["onFailure"]>>;
  readonly progress: AppUpdateCheckProgress;
  readonly promise: Promise<void>;
  readonly stateListeners: Set<NonNullable<AppUpdateCheckOptions["onStateChange"]>>;
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly reject: (cause: unknown) => void;
  readonly resolve: () => void;
}

const UPDATE_CHECK_UNAVAILABLE_ERROR_CODES = new Set([
  "ERR_NOT_AVAILABLE_IN_DEV_CLIENT",
  "ERR_UPDATES_DISABLED",
]);
let appUpdateCheckInFlight: AppUpdateCheckInFlight | undefined;

/** Expo's development launcher reports updates as enabled even though its OTA APIs reject. */
export function isAppUpdateCheckAvailable(client: Pick<AppUpdateClient, "isEnabled"> = Updates) {
  return client.isEnabled && !(typeof __DEV__ !== "undefined" && __DEV__);
}

const trackAtLaunch = (client: Pick<AppUpdateClient, "channel">): ReleaseTrack =>
  client.channel === "nightly" ? "nightly" : "latest";

/** The track the running JS came from. The JS inside the APK is always Stable's. */
export const runningAppUpdateTrack = (
  client: Pick<AppUpdateClient, "channel" | "isEmergencyLaunch"> = Updates,
): ReleaseTrack => (client.isEmergencyLaunch ? "latest" : trackAtLaunch(client));

/**
 * expo-updates launches only updates downloaded under the current header, and keeps the header
 * across restarts. So Nightly's may stay set only once a Nightly update is downloaded; otherwise
 * the next cold start finds nothing to launch. Null restores the APK's own header, which its
 * embedded JS matches.
 */
function requestTrack(
  client: AppUpdateClient,
  deferral: AppUpdateDeferral,
  track: ReleaseTrack,
): void {
  if ((deferral.requestedTrack ?? trackAtLaunch(client)) === track) return;
  client.setUpdateRequestHeadersOverride(
    track === "nightly" ? { "expo-channel-name": "nightly" } : null,
  );
  deferral.requestedTrack = track;
}

/** After a check that downloaded nothing: back to a track that can launch. */
function keepRunningTrack(client: AppUpdateClient, deferral: AppUpdateDeferral): void {
  if (!deferral.pendingInstall) requestTrack(client, deferral, runningAppUpdateTrack(client));
}

export async function runAppUpdateCheck(options: AppUpdateCheckOptions = {}): Promise<void> {
  const client = options.client ?? Updates;
  if (!isAppUpdateCheckAvailable(client)) return;

  if (appUpdateCheckInFlight) {
    await observeAppUpdateCheck(appUpdateCheckInFlight, options);
    if (options.applyMode === "immediate") {
      const deferral = options.deferral ?? appUpdateDeferral;
      const environment = options.environment ?? defaultAppUpdateEnvironment;
      const track = await environment.loadTrack();
      // That check may have read the track before the user changed it.
      const trackChanged = track !== null && track !== runningAppUpdateTrack(client);
      if (deferral.pendingInstall || trackChanged) await runAppUpdateCheck(options);
    }
    return;
  }

  const progress: AppUpdateCheckProgress = {
    failure: undefined,
    state: undefined,
  };
  const failureListeners = new Set<NonNullable<AppUpdateCheckOptions["onFailure"]>>();
  const stateListeners = new Set<NonNullable<AppUpdateCheckOptions["onStateChange"]>>();
  if (options.onFailure) failureListeners.add(options.onFailure);
  if (options.onStateChange) stateListeners.add(options.onStateChange);

  const deferred = createDeferred();
  const inFlight: AppUpdateCheckInFlight = {
    failureListeners,
    progress,
    promise: deferred.promise,
    stateListeners,
  };
  // Publish the operation before any state listener can synchronously re-enter.
  appUpdateCheckInFlight = inFlight;

  const execution = performAppUpdateCheck(client, {
    applyMode: options.applyMode,
    deferral: options.deferral,
    environment: options.environment,
    onFailure: (message) => {
      progress.failure = message;
      notifyListeners(failureListeners, message);
    },
    onStateChange: (state) => {
      progress.state = state;
      notifyListeners(stateListeners, state);
    },
  });
  void execution.then(deferred.resolve, deferred.reject);

  try {
    await deferred.promise;
  } finally {
    if (appUpdateCheckInFlight === inFlight) {
      appUpdateCheckInFlight = undefined;
    }
  }
}

function createDeferred(): Deferred {
  let reject!: Deferred["reject"];
  let resolve!: Deferred["resolve"];
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = () => resolvePromise();
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function notifyListeners<A>(listeners: ReadonlySet<(value: A) => void>, value: A): void {
  // Snapshot listeners so reentrant subscribers receive only observeAppUpdateCheck's explicit replay.
  const snapshot = Array.from(listeners);
  for (const listener of snapshot) listener(value);
}

async function observeAppUpdateCheck(
  inFlight: AppUpdateCheckInFlight,
  options: AppUpdateCheckOptions,
): Promise<void> {
  const onFailure = options.onFailure;
  const onStateChange = options.onStateChange;

  if (onFailure) {
    inFlight.failureListeners.add(onFailure);
    if (inFlight.progress.failure) onFailure(inFlight.progress.failure);
  }
  if (onStateChange) {
    inFlight.stateListeners.add(onStateChange);
    if (inFlight.progress.state) onStateChange(inFlight.progress.state);
  }

  try {
    await inFlight.promise;
  } finally {
    if (onFailure) inFlight.failureListeners.delete(onFailure);
    if (onStateChange) inFlight.stateListeners.delete(onStateChange);
  }
}

async function performAppUpdateCheck(
  client: AppUpdateClient,
  options: AppUpdateCheckOptions,
): Promise<void> {
  const setState = options.onStateChange ?? (() => {});
  const environment = options.environment ?? defaultAppUpdateEnvironment;
  const deferral = options.deferral ?? appUpdateDeferral;

  const track = await environment.loadTrack();
  const requested = deferral.requestedTrack ?? trackAtLaunch(client);
  // What is waiting to install came from the other track.
  if (track !== null && track !== requested) deferral.pendingInstall = false;

  if (options.applyMode === "immediate" && deferral.pendingInstall) {
    await installPendingAppUpdate(client, environment, deferral, options);
    return;
  }

  const settleTrack = () => {
    if (track !== null) keepRunningTrack(client, deferral);
  };
  const leavesNightly = track === "latest" && runningAppUpdateTrack(client) === "nightly";
  setState("checking");
  const check = await settlePromise(async () => {
    if (track !== null) requestTrack(client, deferral, track);
    return client.checkForUpdateAsync().catch((cause: unknown) => {
      if (isNothingPublished(cause)) return { isAvailable: false, isRollBackToEmbedded: false };
      throw cause;
    });
  });
  if (check._tag === "Failure") {
    settleTrack();
    const m = await getMessages();
    reportUpdateFailure(check, m(msg("Could not check for updates.")), options.onFailure, m);
    setState("idle");
    return;
  }
  // Rollback directives report isAvailable: false and isRollBackToEmbedded: true; still drop the running OTA.
  if (!check.value.isAvailable && !check.value.isRollBackToEmbedded) {
    if (leavesNightly) {
      // Stable has nothing newer than what the APK holds or an earlier download, so launch that.
      await applyDownloadedUpdate(client, environment, deferral, options, false);
      return;
    }
    settleTrack();
    setState("current");
    return;
  }

  setState("downloading");
  const fetched = await settlePromise(() => client.fetchUpdateAsync());
  if (fetched._tag === "Failure") {
    settleTrack();
    const m = await getMessages();
    reportUpdateFailure(fetched, m(msg("Could not download the update.")), options.onFailure, m);
    setState("idle");
    return;
  }
  // isNew is always false for a rollback, so it cannot be the sole gate.
  if (!fetched.value.isNew && !fetched.value.isRollBackToEmbedded && !leavesNightly) {
    settleTrack();
    setState("current");
    return;
  }
  // The embedded JS launches only under the APK's own header.
  if (track === "nightly" && fetched.value.isRollBackToEmbedded) {
    requestTrack(client, deferral, "latest");
  }
  await applyDownloadedUpdate(
    client,
    environment,
    deferral,
    options,
    fetched.value.isRollBackToEmbedded,
  );
}

async function applyDownloadedUpdate(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  options: AppUpdateCheckOptions,
  isRollBack: boolean,
): Promise<void> {
  const setState = options.onStateChange ?? (() => {});
  if (options.applyMode === "immediate" || isRollBack || client.isEmergencyLaunch) {
    const outcome = await installAppUpdate(
      client,
      environment,
      deferral,
      options,
      options.applyMode === "immediate",
    );
    if (outcome === "flush-failed") {
      setState("ready");
      armDeferredAppUpdateInstall(client, environment, deferral);
    }
    return;
  }

  setState("ready");
  armDeferredAppUpdateInstall(client, environment, deferral);
}

type AppUpdateInstallOutcome = "installed" | "flush-failed" | "restart-failed" | "needs-reopen";

/** Flush persistence and wait for backgrounding before restarting mounted native surfaces. */
async function installAppUpdate(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  options: AppUpdateCheckOptions,
  userRequested: boolean,
): Promise<AppUpdateInstallOutcome> {
  if (client.isEmergencyLaunch) {
    // expo-updates can't restart then; the next cold start takes the update.
    deferral.pendingInstall = true;
    options.onStateChange?.("reopen");
    return "needs-reopen";
  }
  const m = await getMessages();
  if (deferral.installInProgress) return "installed";
  deferral.installInProgress = true;
  const setState = options.onStateChange ?? (() => {});
  setState("restarting");
  const flushed = await settlePromise(() => environment.flushPendingWrites());
  if (flushed._tag === "Failure") {
    reportUpdateFailure(flushed, m(msg("Could not save pending state.")), undefined, m);
    if (!userRequested) {
      deferral.installInProgress = false;
      return "flush-failed";
    }
  }
  const reloaded = await settlePromise(() => client.reloadAsync());
  if (reloaded._tag === "Failure") {
    reportUpdateFailure(
      reloaded,
      m(msg("Downloaded, but could not restart the app.")),
      options.onFailure,
      m,
    );
    setState("idle");
    deferral.installInProgress = false;
    deferral.pendingInstall = false;
    keepRunningTrack(client, deferral);
    return "restart-failed";
  }
  return "installed";
}

async function installPendingAppUpdate(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  options: AppUpdateCheckOptions,
): Promise<void> {
  await installAppUpdate(client, environment, deferral, options, true);
}

function armDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
): void {
  if (deferral.pendingInstall) return;
  deferral.pendingInstall = true;
  scheduleDeferredAppUpdateInstall(client, environment, deferral, true);
  environment.onForegroundStay(() => {
    void promptDeferredAppUpdateInstall(client, environment, deferral);
  });
}

async function promptDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
): Promise<void> {
  if (!deferral.pendingInstall || deferral.installInProgress) return;
  const installNow = await settlePromise(() => environment.confirmInstallNow());
  if (installNow._tag !== "Success" || !installNow.value) return;
  // Backgrounding may already have started deferred restart while the alert was open; ignore stale acceptance.
  if (!deferral.pendingInstall || deferral.installInProgress) return;
  await installPendingAppUpdate(client, environment, deferral, {});
}

function scheduleDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  includeCurrent: boolean,
): void {
  environment.onNextBackground(() => {
    void applyDeferredAppUpdateInstall(client, environment, deferral);
  }, includeCurrent);
}

async function applyDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
): Promise<void> {
  const m = await getMessages();
  if (!deferral.pendingInstall || deferral.installInProgress) return;
  deferral.installInProgress = true;
  const flushed = await settlePromise(() => environment.flushPendingWrites());
  const safe = await settlePromise(() => environment.isSafeToRestartInBackground());
  if (flushed._tag === "Failure" || safe._tag !== "Success" || !safe.value) {
    if (flushed._tag === "Failure") {
      reportUpdateFailure(flushed, m(msg("Could not save pending state.")), undefined, m);
    }
    deferral.installInProgress = false;
    // Wait for a fresh background transition after failure to avoid same-session retry loops.
    scheduleDeferredAppUpdateInstall(client, environment, deferral, false);
    return;
  }
  const reloaded = await settlePromise(() => client.reloadAsync());
  if (reloaded._tag === "Failure") {
    reportUpdateFailure(
      reloaded,
      m(msg("Downloaded, but could not restart the app.")),
      undefined,
      m,
    );
    deferral.installInProgress = false;
    deferral.pendingInstall = false;
    keepRunningTrack(client, deferral);
  }
}

async function defaultLoadTrack(): Promise<ReleaseTrack | null> {
  const { hasAppUpdateTracks, loadAppUpdateTrack } = await import("./update-track");
  // An unreadable choice must not move the app to the other track.
  return hasAppUpdateTracks() ? loadAppUpdateTrack().catch(() => null) : null;
}

async function defaultConfirmInstallNow(): Promise<boolean> {
  const m = await getMessages();
  const Dialog = await import("../../components/ui/Dialog");
  return new Promise<boolean>((resolve) => {
    Dialog.alert(
      m(msg("Update ready")),
      m(
        msg(
          "A new version has been downloaded and installs automatically the next time you leave the app. Install it now instead?",
        ),
      ),
      [
        { onPress: () => resolve(false), style: "cancel", text: m(msg("Later")) },
        { onPress: () => resolve(true), text: m(msg("Install Now")) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

async function defaultFlushPendingWrites(): Promise<void> {
  const results = await Promise.allSettled([
    import("../../state/use-composer-drafts").then((drafts) => drafts.flushComposerDrafts()),
    import("../../state/thread-outbox").then((outbox) => outbox.flushThreadOutbox()),
  ]);
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

async function defaultIsSafeToRestartInBackground(): Promise<boolean> {
  const { isForegroundHandoffActive } = await import("../../lib/foreground-handoff");
  if (isForegroundHandoffActive()) return false;
  return AppState.currentState === "background";
}

function defaultOnNextBackground(apply: () => void, includeCurrent: boolean): void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "background") return;
    subscription.remove();
    apply();
  });
  if (includeCurrent && AppState.currentState === "background") {
    subscription.remove();
    apply();
  }
}

const DEFERRED_INSTALL_PROMPT_AFTER_MS = 30 * 60 * 1000;

/** iOS inactive blips, including the app switcher, leave this timer running. */
function defaultOnForegroundStay(apply: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    timer ??= setTimeout(() => {
      subscription.remove();
      apply();
    }, DEFERRED_INSTALL_PROMPT_AFTER_MS);
  };
  const disarm = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") arm();
    else if (state === "background") disarm();
  });
  if (AppState.currentState === "active") arm();
}

const defaultAppUpdateEnvironment: AppUpdateEnvironment = {
  loadTrack: defaultLoadTrack,
  confirmInstallNow: defaultConfirmInstallNow,
  flushPendingWrites: defaultFlushPendingWrites,
  isSafeToRestartInBackground: defaultIsSafeToRestartInBackground,
  onNextBackground: defaultOnNextBackground,
  onForegroundStay: defaultOnForegroundStay,
};

function reportUpdateFailure(
  result: AtomCommandResult<unknown, unknown>,
  fallback: string,
  onFailure: AppUpdateCheckOptions["onFailure"],
  m: M,
): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  if (isAppUpdateUnavailableError(error)) return;

  reportAtomCommandResult(result, { label: "app update check" });
  onFailure?.(error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : fallback);
}

/** The update host is static files: a track without an update for this APK has no manifest. */
function isNothingPublished(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    cause.message.includes("Remote update request not successful: HTTP 404")
  );
}

function isAppUpdateUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = error.code;
  return typeof code === "string" && UPDATE_CHECK_UNAVAILABLE_ERROR_CODES.has(code);
}

const FOREGROUND_APP_UPDATE_RECHECK_AFTER_MS = 15 * 60 * 1000;

/** Runs `check` now, then whenever the app returns from a long stay in the background. */
export function checkAtLaunchAndReturn(check: () => void): () => void {
  check();
  let backgroundedAtMs: number | null = null;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") {
      backgroundedAtMs = Date.now();
      return;
    }
    if (state !== "active") return;
    const recheck =
      backgroundedAtMs !== null &&
      Date.now() - backgroundedAtMs >= FOREGROUND_APP_UPDATE_RECHECK_AFTER_MS;
    backgroundedAtMs = null;
    if (recheck) check();
  });
  return () => subscription.remove();
}

/** App-lifetime over-the-air update checks. */
export function installAppUpdateChecks(
  client: AppUpdateClient = Updates,
  deferral: AppUpdateDeferral = appUpdateDeferral,
): () => void {
  if (!isAppUpdateCheckAvailable(client)) return () => undefined;
  return checkAtLaunchAndReturn(() => {
    if (!deferral.pendingInstall) void runAppUpdateCheck({ client, deferral });
  });
}
