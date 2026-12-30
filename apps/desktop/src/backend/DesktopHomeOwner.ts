// oxlint-disable effecttsgo/node-builtin-import -- The lock check runs between two synchronous SQLite calls.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { readServerFile } from "../app/readServerFile.ts";
import { m } from "../i18n/messages.ts";
import { BACKEND_QUIT_STOP_TIMEOUT } from "./DesktopBackendManager.ts";

// The fields of the server's `server-runtime.json` that identify the owner of a T3 home.
const HomeOwnerRuntimeState = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  serviceManaged: Schema.optional(Schema.Boolean),
  serverVersion: Schema.optional(Schema.String),
});
export type HomeOwner = typeof HomeOwnerRuntimeState.Type;

const decodeHomeOwner = Schema.decodeUnknownOption(Schema.fromJsonString(HomeOwnerRuntimeState));

/** Signal 0 only probes existence; EPERM still means alive. */
const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Whether a server holds the T3 home's ownership lock (an exclusive transaction on
 * `server-owner.sqlite`). A read-only read is refused with SQLITE_BUSY only while it is held.
 */
export const isOwnershipLockHeld = (stateDir: string, path: Path.Path): Effect.Effect<boolean> =>
  Effect.sync(() => isLockHeld(path.join(stateDir, "server-owner.sqlite")));

const isLockHeld = (file: string): boolean => {
  try {
    const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.prepare("SELECT count(*) FROM sqlite_master").get();
      return false;
    } finally {
      db.close();
    }
  } catch (cause) {
    // Anything but SQLITE_BUSY (a missing file included) leaves the decision to the backend.
    return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
  }
};

/**
 * The same for the sandboxed server's folder, where that server could put a pipe in the file's place:
 * SQLite would wait on it forever, on main's own thread. SQLite opens files by name only, so main
 * checks and opens a second name for the file, in a folder the server can't change. Locks belong to
 * the file, not its name.
 */
const isSandboxedOwnershipLockHeld = Effect.fn("DesktopHomeOwner.isSandboxedOwnershipLockHeld")(
  function* () {
    const { stateDir, mainPrivateDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const path = yield* Path.Path;
    return yield* Effect.sync(() => {
      // A folder, for whatever SQLite puts beside the file.
      const folder = path.join(mainPrivateDir, "server-owner-check");
      const link = path.join(folder, "server-owner.sqlite");
      const remove = () => NodeFS.rmSync(folder, { recursive: true, force: true });
      try {
        remove();
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.linkSync(path.join(stateDir, "server-owner.sqlite"), link);
        return NodeFS.lstatSync(link).isFile() && isLockHeld(link);
      } catch {
        // As above: no file, or none that can be checked, is left to the backend.
        return false;
      } finally {
        remove();
      }
    });
  },
);

const isHomeOwnershipLocked = Effect.fn("DesktopHomeOwner.isHomeOwnershipLocked")(function* () {
  const { stateDir, serverInFlatpakSandbox } = yield* DesktopEnvironment.DesktopEnvironment;
  return serverInFlatpakSandbox
    ? yield* isSandboxedOwnershipLockHeld()
    : yield* isOwnershipLockHeld(stateDir, yield* Path.Path);
});

// A quitting app's backend holds the lock until it exits, which can outlast the relaunch of an update.
const HOME_OWNERSHIP_RELEASE_GRACE = Duration.sum(BACKEND_QUIT_STOP_TIMEOUT, Duration.seconds(3));
// A background service holds the lock for good; don't keep the user from hearing that.
const SERVICE_OWNERSHIP_GRACE = Duration.seconds(10);
const HOME_OWNERSHIP_RELEASE_POLL_INTERVAL = Duration.millis(250);

/** The live server recorded as owning the desktop's T3 home. Only call once the ownership lock is known held: a live PID alone may be reused. */
export const readLiveHomeOwner = Effect.fn("DesktopHomeOwner.readLiveHomeOwner")(function* () {
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* readServerFile(path.join(stateDir, "server-runtime.json")).pipe(Effect.option);
  return Option.flatMap(raw, decodeHomeOwner).pipe(
    Option.filter((owner) => isProcessAlive(owner.pid)),
  );
});

/** Whether the ownership lock is free, or frees within the grace a shutting-down server needs. */
export const awaitHomeOwnershipRelease = Effect.fn("DesktopHomeOwner.awaitHomeOwnershipRelease")(
  function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    let checkedForService = false;
    while (yield* isHomeOwnershipLocked()) {
      const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
      if (waitedMs >= Duration.toMillis(HOME_OWNERSHIP_RELEASE_GRACE)) return false;
      if (!checkedForService && waitedMs >= Duration.toMillis(SERVICE_OWNERSHIP_GRACE)) {
        checkedForService = true;
        const owner = yield* readLiveHomeOwner();
        if (Option.exists(owner, ({ serviceManaged }) => serviceManaged === true)) return false;
        continue;
      }
      yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
    }
    return true;
  },
);

/**
 * For a home whose owner is unknown. `baseDir` is the T3 home itself (not its `userdata`), or null
 * when the backend's home is not known here, as for a WSL distro without an absolute T3CODE_HOME.
 */
export const unknownHomeOwnerMessage = (baseDir: string | null): string =>
  baseDir === null
    ? m(
        msg(
          "Another T3 Code server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try `t3 update`. If the older launcher cannot update, run `t3 service uninstall` and optionally reinstall with `t3 service install` from a current CLI. Use `npx t3@latest` if `t3` is missing or outdated, and pass `--base-dir` with the service's T3 home to each command. Then reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
        ),
      )
    : m(
        msg`Another T3 Code server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try \`t3 update\`. If the older launcher cannot update, run \`t3 service uninstall\` and optionally reinstall with \`t3 service install\` from a current CLI. Use \`npx t3@latest\` if \`t3\` is missing or outdated, and pass \`${{ flag: `--base-dir "${baseDir}"` }}\` to each command. Then reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
      );

/** `baseDir` is the T3 home itself, not its `userdata` state directory. */
export const homeOwnedMessage = (owner: Option.Option<HomeOwner>, baseDir: string): string => {
  const uninstallCommand = `t3 service uninstall --base-dir "${baseDir}"`;
  // A server under a packaged f10-gateway records port 0: it has none to name.
  return Option.match(
    Option.filter(owner, ({ port }) => port !== 0),
    {
      onNone: () => unknownHomeOwnerMessage(baseDir),
      onSome: (owner) => {
        const variables = {
          pid: String(owner.pid),
          port: String(owner.port),
          version: owner.serverVersion ?? "",
        };
        if (owner.serviceManaged) {
          return owner.serverVersion
            ? m(
                msg`The T3 Code background service is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}, version ${{ version: variables.version }}). Stop it with \`${{ command: uninstallCommand }}\` and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
              )
            : m(
                msg`The T3 Code background service is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}). Stop it with \`${{ command: uninstallCommand }}\` and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
              );
        }
        return owner.serverVersion
          ? m(
              msg`Another T3 Code server (for example \`t3 serve\`, or one started over SSH) is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}, version ${{ version: variables.version }}). If a T3 Code app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
            )
          : m(
              msg`Another T3 Code server (for example \`t3 serve\`, or one started over SSH) is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}). If a T3 Code app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
            );
      },
    },
  );
};

export const TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE = 0;

/** Offers to open without a local server while the background service owns this T3 home. */
export const serviceOwnedHomePrompt = (): Electron.MessageBoxOptions => ({
  type: "warning",
  message: m(msg("Turn off local environment?")),
  detail: m(
    msg(
      "The background service is already running, so T3 Code can't start its own server. The service keeps running, and you can connect to it in Settings → Environments.",
    ),
  ),
  buttons: [m(msg("Turn off and open")), m(msg({ context: "button, quits the app" })`Quit`)],
  defaultId: TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE,
  cancelId: 1,
});
