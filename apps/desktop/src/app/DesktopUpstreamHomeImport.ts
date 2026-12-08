// @effect-diagnostics nodeBuiltinImport:off - Node's cp clones files on copy-on-write filesystems.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  HOME_DIRECTORY_NAME,
  PRODUCT_NAME,
  UPSTREAM_HOME_DIRECTORY_NAME,
  UPSTREAM_PRODUCT_NAME,
} from "@t3tools/shared/distribution";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

/**
 * F10 Code's first start offers to bring T3 Code's home (`~/.t3`) into its own (`~/.f10`).
 * The arrival of the database marks the import done, so an interrupted import is offered again.
 */
const { logInfo, logWarning } = makeComponentLogger("desktop-upstream-home-import");

export type ImportMode = "copy" | "move";

// Threads record absolute paths into these, so they stay where the threads expect them.
const KEPT_IN_PLACE = new Set(["worktrees", "scratch", "dev"]);
// Rebuilt or downloaded again when needed. VM disks are sparse and could copy at full size.
const NOT_COPIED = new Set(["vm", "caches", "tools"]);
// The old home's logs and the runtime files of its last server.
const STATE_KEPT_IN_PLACE = new Set([
  "logs",
  "server-runtime.json",
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
]);
const DATABASE = "statev2.sqlite";

/** Home-relative entries to bring over, the database last and its main file after its log. */
export function planImport(
  mode: ImportMode,
  homeEntries: ReadonlyArray<string>,
  stateEntries: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const home = homeEntries.filter(
    (name) =>
      name !== "userdata" && !KEPT_IN_PLACE.has(name) && (mode === "move" || !NOT_COPIED.has(name)),
  );
  const state = stateEntries.filter((name) => !STATE_KEPT_IN_PLACE.has(name));
  const isDatabase = (name: string) => name.startsWith(DATABASE);
  return [
    ...home,
    ...[
      ...state.filter((name) => !isDatabase(name)),
      ...state.filter((name) => isDatabase(name) && name !== DATABASE),
      ...state.filter((name) => name === DATABASE),
    ].map((name) => `userdata/${name}`),
  ];
}

class UpstreamHomeImportError extends Schema.TaggedError<UpstreamHomeImportError>()(
  "UpstreamHomeImportError",
  { entry: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not bring over ${this.entry}.`;
  }
}

const SettingsDocument = fromJsonStringPretty(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsDocument);
const encodeSettings = Schema.encodeEffect(SettingsDocument);

export const offer = Effect.fn("desktop.upstreamHomeImport.offer")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const forkHome = path.join(environment.homeDirectory, HOME_DIRECTORY_NAME);
  const upstreamHome = path.join(environment.homeDirectory, UPSTREAM_HOME_DIRECTORY_NAME);
  const upstreamState = path.join(upstreamHome, "userdata");
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  // A T3CODE_HOME of its own, or dev state, never takes T3 Code's data.
  if (environment.isDevelopment || environment.baseDir !== forkHome) return "continue" as const;
  if (yield* exists(path.join(environment.stateDir, DATABASE))) return "continue" as const;
  if (!(yield* exists(path.join(upstreamState, DATABASE)))) return "continue" as const;

  yield* fs.makeDirectory(environment.stateDir, { recursive: true }).pipe(Effect.orDie);
  const deviceOf = (target: string) =>
    fs.stat(target).pipe(
      Effect.map((info) => info.dev),
      Effect.orElseSucceed(() => -1),
    );
  // A rename cannot cross filesystems, as when ~/.t3 links to another disk.
  const canMove = (yield* deviceOf(upstreamHome)) === (yield* deviceOf(forkHome));

  while (true) {
    const mode = yield* choose(canMove);
    if (mode === "fresh") {
      yield* logInfo("starting without T3 Code's data");
      return "continue" as const;
    }
    if (yield* DesktopHomeOwner.isOwnershipLockHeld(upstreamState, path)) {
      yield* dialog.showErrorBox(
        `${UPSTREAM_PRODUCT_NAME} is running`,
        `Quit ${UPSTREAM_PRODUCT_NAME} and stop any \`t3\` server using ~/${UPSTREAM_HOME_DIRECTORY_NAME}, then choose again.`,
      );
      continue;
    }
    return yield* importHome(mode, upstreamHome, forkHome).pipe(
      Effect.as("relaunch" as const),
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          yield* logWarning("import failed", { mode, cause: Cause.pretty(cause) });
          const failure = Cause.squash(cause);
          yield* dialog.showErrorBox(
            `${PRODUCT_NAME} could not finish`,
            `${failure instanceof Error ? failure.message : String(failure)}\n\nNothing was deleted. Open ${PRODUCT_NAME} again to continue where it stopped.`,
          );
          return "quit" as const;
        }),
      ),
    );
  }
});

const choose = Effect.fn("desktop.upstreamHomeImport.choose")(function* (canMove: boolean) {
  const dialog = yield* ElectronDialog.ElectronDialog;
  const buttons = canMove ? ["Move", "Copy", "Start fresh"] : ["Copy", "Start fresh"];
  const detail = [
    `${PRODUCT_NAME} keeps its data in ~/${HOME_DIRECTORY_NAME}. Your ${UPSTREAM_PRODUCT_NAME} threads, projects, settings and sign-ins are in ~/${UPSTREAM_HOME_DIRECTORY_NAME}.`,
    ...(canMove
      ? [`Move: ${PRODUCT_NAME} takes the data over, and ${UPSTREAM_PRODUCT_NAME} starts empty.`]
      : []),
    `Copy: each app keeps its own copy from now on. VM threads start new VMs.`,
    `Either way, worktrees and No project folders stay in ~/${UPSTREAM_HOME_DIRECTORY_NAME}, where your threads expect them. ${PRODUCT_NAME} restarts when it is done.`,
  ].join("\n\n");
  const { response } = yield* dialog
    .showMessageBox({
      type: "question",
      title: PRODUCT_NAME,
      message: `Bring your ${UPSTREAM_PRODUCT_NAME} data into ${PRODUCT_NAME}?`,
      detail,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: buttons.length - 1, checkboxChecked: false })));
  const choice = buttons[response];
  return choice === "Move" ? "move" : choice === "Copy" ? "copy" : "fresh";
});

const importHome = Effect.fn("desktop.upstreamHomeImport.importHome")(function* (
  mode: ImportMode,
  upstreamHome: string,
  forkHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [] as string[]));
  const entries = planImport(
    mode,
    yield* list(upstreamHome),
    yield* list(path.join(upstreamHome, "userdata")),
  );
  yield* logInfo("importing T3 Code's home", { mode, entries: entries.length });
  for (const entry of entries) {
    yield* transfer(mode, path.join(upstreamHome, entry), path.join(forkHome, entry)).pipe(
      Effect.mapError((cause) => new UpstreamHomeImportError({ entry, cause })),
    );
  }
  if (mode === "move") {
    yield* keepManagingWorktrees(
      path.join(forkHome, "userdata", "settings.json"),
      path.join(upstreamHome, "worktrees"),
    );
  }
  yield* logInfo("imported T3 Code's home", { mode });
});

/** Never merges folders: a folder already in the new home (its fresh logs) stays as it is. */
const transfer = Effect.fn("desktop.upstreamHomeImport.transfer")(function* (
  mode: ImportMode,
  from: string,
  to: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = yield* fs.stat(to).pipe(Effect.option);
  if (target._tag === "Some" && target.value.type === "Directory") {
    yield* logWarning("left a folder the new home already has", { to });
    return;
  }
  yield* fs.makeDirectory(path.dirname(to), { recursive: true });
  if (mode === "move") return yield* fs.rename(from, to);
  // Copied beside its destination, then renamed into place, so a partial copy never counts.
  const staging = `${to}.importing`;
  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.rm(staging, { recursive: true, force: true });
      await NodeFSP.cp(from, staging, {
        recursive: true,
        mode: NodeFS.constants.COPYFILE_FICLONE,
        verbatimSymlinks: true,
        // Sockets and pipes belong to the old home's running processes.
        filter: async (source) => {
          const info = await NodeFSP.lstat(source);
          return info.isFile() || info.isDirectory() || info.isSymbolicLink();
        },
      });
      await NodeFSP.rename(staging, to);
    },
    catch: (cause) => new UpstreamHomeImportError({ entry: from, cause }),
  });
});

/** Keeps cleanup and recreation working for the worktrees that stay in the old home. */
const keepManagingWorktrees = Effect.fn("desktop.upstreamHomeImport.keepManagingWorktrees")(
  function* (settingsPath: string, worktrees: string) {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(worktrees))) return;
    const raw = yield* fs.readFileString(settingsPath).pipe(Effect.orElseSucceed(() => "{}"));
    const settings = yield* decodeSettings(raw);
    const previous = Array.isArray(settings.previousWorktreesDirectories)
      ? settings.previousWorktreesDirectories
      : [];
    if (previous.includes(worktrees)) return;
    const next = { ...settings, previousWorktreesDirectories: [...previous, worktrees] };
    yield* fs.writeFileString(settingsPath, `${yield* encodeSettings(next)}\n`);
  },
);
