// oxlint-disable effecttsgo/node-builtin-import -- The portal hands updater events to the same listeners electron-updater does.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Variant, sessionBus, type ClientInterface, type MessageBus } from "dbus-next";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DesktopManualUpdate } from "@t3tools/contracts/ipc";
import { flatpakUpdateFeedFileName, type ReleaseTrack } from "@t3tools/shared/cliRelease";
import {
  FLATPAK_ALLOW_UPDATES_COMMAND,
  FLATPAK_UPDATE_COMMAND,
} from "@t3tools/shared/hostCommands";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";

import {
  ElectronUpdater,
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
} from "./ElectronUpdater.ts";

const PORTAL = "org.freedesktop.portal.Flatpak";
const PORTAL_PATH = "/org/freedesktop/portal/Flatpak";
const UPDATE_MONITOR = "org.freedesktop.portal.Flatpak.UpdateMonitor";
const SPAWN_LATEST_VERSION = 2;
const PROGRESS_EMPTY = 1;
const PROGRESS_DONE = 2;
const PROGRESS_ERROR = 3;
// Flatpak writes this into the running version's files once it has installed another one.
const UPDATED_MARKER = "/app/.updated";
// Chromium's single-instance lock is a symlink it removes on exit. The new version waits for it,
// or its launch would only hand its arguments to this quitting instance; a crash leaves it behind.
const WAIT_FOR_EXIT_THEN_START =
  'i=0; while [ -L "$1" ] && [ "$i" -lt 150 ]; do sleep 0.2; i=$((i + 1)); done; exec f10code';

/** The `version:` of an update feed, which for the Flatpak names no files. */
function feedVersion(feed: string): string | undefined {
  return feed.match(/^version:\s*['"]?([^'"\s]+)/m)?.[1];
}

/** Overall percent of a portal update, whose ops each report their own 0-100. */
function overallPercent(nOps: number, op: number, progress: number): number {
  const percent = nOps > 0 ? ((Math.min(op, nOps - 1) + progress / 100) / nOps) * 100 : progress;
  return Math.max(0, Math.min(100, percent));
}

const nul = (value: string) => Buffer.from(`${value}\0`);

const variantValue = (info: Record<string, Variant>, key: string): unknown => info[key]?.value;

function call(target: ClientInterface, method: string, ...args: Array<unknown>): Promise<unknown> {
  const fn: unknown = target[method];
  if (typeof fn !== "function") throw new Error(`The Flatpak portal has no ${method}.`);
  return (fn as (...args: Array<unknown>) => Promise<unknown>).apply(target, args);
}

function readFeedUrl(): string | undefined {
  try {
    const yml = NodeFS.readFileSync(NodePath.join(process.resourcesPath, "app-update.yml"), "utf8");
    return yml.match(/^url:\s*(\S+)/m)?.[1];
  } catch {
    return undefined;
  }
}

/** An update only the user can finish, with a command on the host. */
class ManualUpdateError extends Schema.TaggedError<ManualUpdateError>()("ManualUpdateError", {
  reason: DesktopManualUpdate,
  message: Schema.String,
}) {}
const isManualUpdateError = Schema.is(ManualUpdateError);

// The portal's Update returns at once and reports refusals in its Progress signal's `error`.
function portalError(name: unknown, message: unknown): Error {
  // New permissions, or a desktop without an Access portal: only the message tells them apart.
  if (name === "org.freedesktop.DBus.Error.NotSupported") {
    return new ManualUpdateError({
      reason: "new-permissions",
      message: `Flatpak can't install this update from inside the app (${String(message)}). Run ${FLATPAK_UPDATE_COMMAND}.`,
    });
  }
  // Flatpak ignores portals.conf, so outside GNOME it can pick GNOME's dialog, which needs GNOME Shell.
  if (name === "org.freedesktop.DBus.Error.ServiceUnknown") {
    return new ManualUpdateError({
      reason: "cannot-ask",
      message: `Flatpak couldn't ask you to allow updates from inside the app on this desktop. To allow them, run ${FLATPAK_ALLOW_UPDATES_COMMAND}, then try again. Or run ${FLATPAK_UPDATE_COMMAND}.`,
    });
  }
  if (name === "org.freedesktop.DBus.Error.AccessDenied") {
    return new ManualUpdateError({
      reason: "not-allowed",
      message: `Updates from inside the app are not allowed for F10 Code. To allow them, run ${FLATPAK_ALLOW_UPDATES_COMMAND}, then try again. Or run ${FLATPAK_UPDATE_COMMAND}.`,
    });
  }
  return new Error(typeof message === "string" && message ? message : "Flatpak update failed.");
}

/**
 * Runs the update through the Flatpak portal, which updates only this app on its installed branch.
 * The Flatpak has feeds of its own, which name a version only once the repository has it.
 */
export const make = (installedChannel: ReleaseTrack): ElectronUpdater["Service"] => {
  const events = new NodeEvents.EventEmitter();
  const appVersion = Electron.app.getVersion();
  let feedUrl = readFeedUrl();
  let channel: string = installedChannel;
  let allowDowngrade = false;
  let offered: { version: string; releaseDate?: string } | undefined;
  let downloaded = false;
  let awaitingOutsideUpdate = false;

  const finishDownload = (version: string) => {
    downloaded = true;
    events.emit("update-downloaded", { version });
  };

  /** Offers the restart once the user has run `flatpak update` in a terminal. */
  const awaitOutsideUpdate = (version: string) => {
    if (awaitingOutsideUpdate) return;
    awaitingOutsideUpdate = true;
    NodeFS.watchFile(UPDATED_MARKER, { interval: 2_000, persistent: false }, (marker) => {
      if (marker.nlink === 0) return;
      NodeFS.unwatchFile(UPDATED_MARKER);
      awaitingOutsideUpdate = false;
      finishDownload(version);
    });
  };

  const check = async () => {
    events.emit("checking-for-update");
    // The installed branch is the only one the portal can update to.
    if (channel !== installedChannel || feedUrl === undefined) {
      offered = undefined;
      events.emit("update-not-available");
      return;
    }
    const url = `${feedUrl.replace(/\/+$/, "")}/${flatpakUpdateFeedFileName(installedChannel, HostProcess.Architecture.defaultValue())}`;
    const response = await Electron.net.fetch(url, { cache: "no-store" });
    // No Flatpak of this track and architecture has been published yet.
    if (response.status === 404) {
      offered = undefined;
      events.emit("update-not-available");
      return;
    }
    if (!response.ok) throw new Error(`The update feed answered HTTP ${response.status}.`);
    const feed = await response.text();
    const version = feedVersion(feed);
    if (version === undefined) throw new Error("The update feed names no version.");
    const order = compareSemverVersions(version, appVersion);
    if (order > 0 || (allowDowngrade && order < 0)) {
      const releaseDate = feed.match(/^releaseDate:\s*['"]?([^'"\s]+)/m)?.[1];
      offered = releaseDate === undefined ? { version } : { version, releaseDate };
      events.emit("update-available", offered);
    } else {
      offered = undefined;
      events.emit("update-not-available");
    }
  };

  const update = async (bus: MessageBus, version: string) => {
    const portal = (await bus.getProxyObject(PORTAL, PORTAL_PATH)).getInterface(PORTAL);
    const monitorPath = (await call(portal, "CreateUpdateMonitor", {
      handle_token: new Variant("s", `f10_${NodeCrypto.randomUUID().replaceAll("-", "")}`),
    })) as string;
    const monitor = (await bus.getProxyObject(PORTAL, monitorPath)).getInterface(UPDATE_MONITOR);
    try {
      await new Promise<void>((resolve, reject) => {
        monitor.on("Progress", (info: Record<string, Variant>) => {
          const status = Number(variantValue(info, "status") ?? 0);
          if (status === PROGRESS_DONE) return resolve();
          if (status === PROGRESS_EMPTY) {
            return reject(
              new Error(
                `F10 Code ${version} isn't in the Flatpak repository yet. Try again later.`,
              ),
            );
          }
          if (status === PROGRESS_ERROR) {
            return reject(
              portalError(variantValue(info, "error"), variantValue(info, "error_message")),
            );
          }
          events.emit("download-progress", {
            percent: overallPercent(
              Number(variantValue(info, "n_ops") ?? 0),
              Number(variantValue(info, "op") ?? 0),
              Number(variantValue(info, "progress") ?? 0),
            ),
          });
        });
        call(monitor, "Update", "", {}).catch((error: unknown) =>
          reject(error instanceof Error ? error : new Error(String(error))),
        );
      });
    } finally {
      await call(monitor, "Close").catch(() => undefined);
    }
  };

  const relaunchLatest = async () => {
    const bus = sessionBus();
    try {
      const portal = (await bus.getProxyObject(PORTAL, PORTAL_PATH)).getInterface(PORTAL);
      const lock = NodePath.join(Electron.app.getPath("userData"), "SingletonLock");
      await call(
        portal,
        "Spawn",
        nul(process.cwd()),
        ["/bin/sh", "-c", WAIT_FOR_EXIT_THEN_START, "sh", lock].map(nul),
        {},
        {},
        SPAWN_LATEST_VERSION,
        {},
      );
    } finally {
      bus.disconnect();
    }
  };

  type Listener = (...args: Array<unknown>) => void;

  return ElectronUpdater.of({
    setFeedURL: Effect.fn("FlatpakUpdater.setFeedURL")(function (options) {
      return Effect.sync(() => {
        const url = (options as { url?: unknown }).url;
        if (typeof url === "string") feedUrl = url;
      });
    }),
    setAutoDownload: Effect.fn("FlatpakUpdater.setAutoDownload")(function* () {}),
    setAutoInstallOnAppQuit: Effect.fn("FlatpakUpdater.setAutoInstallOnAppQuit")(function* () {}),
    setChannel: Effect.fn("FlatpakUpdater.setChannel")(function (value) {
      return Effect.sync(() => {
        channel = value;
      });
    }),
    setAllowPrerelease: Effect.fn("FlatpakUpdater.setAllowPrerelease")(function* () {}),
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: Effect.fn("FlatpakUpdater.setAllowDowngrade")(function (value) {
      return Effect.sync(() => {
        allowDowngrade = value;
      });
    }),
    setFullChangelog: Effect.fn("FlatpakUpdater.setFullChangelog")(function* () {}),
    setDisableDifferentialDownload: Effect.fn("FlatpakUpdater.setDisableDifferentialDownload")(
      function* () {},
    ),
    checkForUpdates: Effect.fn("FlatpakUpdater.checkForUpdates")(function () {
      return Effect.tryPromise({
        try: check,
        catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
      });
    }),
    downloadUpdate: Effect.tryPromise({
      try: async () => {
        if (offered === undefined) throw new Error("No update to download.");
        const { version } = offered;
        const bus = sessionBus();
        try {
          await update(bus, version);
        } catch (error) {
          // A newer version is installed already, so a restart gets the user further than the error.
          if (!NodeFS.existsSync(UPDATED_MARKER)) {
            if (isManualUpdateError(error)) awaitOutsideUpdate(version);
            throw error;
          }
        } finally {
          bus.disconnect();
        }
        finishDownload(version);
      },
      catch: (cause) =>
        new ElectronUpdaterDownloadUpdateError({
          channel,
          cause,
          ...(isManualUpdateError(cause) ? { manualUpdate: cause.reason } : {}),
        }),
    }),
    prepareInstall: Effect.void,
    quitAndInstall: Effect.fn("FlatpakUpdater.quitAndInstall")(function ({
      isSilent,
      isForceRunAfter,
    }) {
      return Effect.tryPromise({
        try: async () => {
          if (!downloaded) throw new Error("No downloaded update to install.");
          if (isForceRunAfter) await relaunchLatest();
          // As electron-updater does, so the lifecycle lets this quit through.
          Electron.autoUpdater.emit("before-quit-for-update");
          Electron.app.quit();
        },
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({ channel, isSilent, isForceRunAfter, cause }),
      });
    }),
    on: Effect.fn("FlatpakUpdater.on")(function (eventName, listener) {
      const untyped = listener as unknown as Listener;
      return Effect.acquireRelease(
        Effect.sync(() => {
          events.on(eventName, untyped);
        }),
        () =>
          Effect.sync(() => {
            events.removeListener(eventName, untyped);
          }),
      ).pipe(Effect.asVoid);
    }),
  });
};
