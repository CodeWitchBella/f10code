// oxlint-disable effecttsgo/node-builtin-import -- Node's cp clones files on copy-on-write filesystems.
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
import { msg } from "gt-i18n";

import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { mBothApps } from "../i18n/messages.ts";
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
    return mBothApps(msg`Could not bring over ${{ entry: this.entry }}.`);
  }
}

const SettingsDocument = fromJsonStringPretty(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsDocument);
const encodeSettings = Schema.encodeEffect(SettingsDocument);

const names = {
  product: PRODUCT_NAME,
  upstream: UPSTREAM_PRODUCT_NAME,
  home: `~/${HOME_DIRECTORY_NAME}`,
  upstreamHome: `~/${UPSTREAM_HOME_DIRECTORY_NAME}`,
};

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
        mBothApps(msg`${{ upstream: names.upstream }} is running`),
        mBothApps(
          msg`Quit ${{ upstream: names.upstream }} and stop any ${{ command: "t3" }} server using ${{ upstreamHome: names.upstreamHome }}, then choose again.`,
        ),
      );
      continue;
    }
    const run =
      mode === "copy"
        ? Effect.acquireUseRelease(
            showCopyProgress().pipe(Effect.option),
            () => importHome(mode, upstreamHome, forkHome),
            (window) =>
              Effect.sync(() => {
                if (window._tag === "Some" && !window.value.isDestroyed()) window.value.destroy();
              }),
          )
        : importHome(mode, upstreamHome, forkHome);
    return yield* run.pipe(
      Effect.as("relaunch" as const),
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          yield* logWarning("import failed", { mode, cause: Cause.pretty(cause) });
          const failure = Cause.squash(cause);
          const reason = failure instanceof Error ? failure.message : String(failure);
          yield* dialog.showErrorBox(
            mBothApps(msg`${{ product: names.product }} could not finish`),
            `${reason}\n\n${mBothApps(msg`Nothing was deleted. Open ${{ product: names.product }} again to continue where it stopped.`)}`,
          );
          return "quit" as const;
        }),
      ),
    );
  }
});

const choose = Effect.fn("desktop.upstreamHomeImport.choose")(function* (canMove: boolean) {
  const dialog = yield* ElectronDialog.ElectronDialog;
  const fresh = {
    mode: "fresh",
    label: mBothApps(msg({ context: "button" })`Start fresh`),
  } as const;
  const choices: ReadonlyArray<{ mode: ImportMode | "fresh"; label: string }> = [
    ...(canMove
      ? [{ mode: "move", label: mBothApps(msg({ context: "button" })`Move`) } as const]
      : []),
    { mode: "copy", label: mBothApps(msg({ context: "button" })`Copy`) },
    fresh,
  ];
  const detail = [
    mBothApps(
      msg`${{ product: names.product }} keeps its data in ${{ home: names.home }}. Your ${{ upstream: names.upstream }} threads, projects, settings and sign-ins are in ${{ upstreamHome: names.upstreamHome }}.`,
    ),
    ...(canMove
      ? [
          mBothApps(
            msg`Move: ${{ product: names.product }} takes the data over, and ${{ upstream: names.upstream }} starts empty.`,
          ),
        ]
      : []),
    mBothApps(msg`Copy: each app keeps its own copy from now on. VM threads start new VMs.`),
    mBothApps(
      msg`Either way, worktrees and No project folders stay in ${{ upstreamHome: names.upstreamHome }}, where your threads expect them. ${{ product: names.product }} restarts when it is done.`,
    ),
  ].join("\n\n");
  const { response } = yield* dialog
    .showMessageBox({
      type: "question",
      title: PRODUCT_NAME,
      message: mBothApps(
        msg`Bring your ${{ upstream: names.upstream }} data into ${{ product: names.product }}?`,
      ),
      detail,
      buttons: choices.map((choice) => choice.label),
      defaultId: 0,
      cancelId: choices.length - 1,
      noLink: true,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: choices.length - 1, checkboxChecked: false })));
  return (choices[response] ?? fresh).mode;
});

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

/** A copy of a large home can take minutes on disks that cannot clone files. */
const showCopyProgress = Effect.fn("desktop.upstreamHomeImport.showCopyProgress")(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const title = mBothApps(msg`Copying your ${{ upstream: names.upstream }} data`);
  const body = mBothApps(
    msg`This can take a few minutes. ${{ product: names.product }} opens when it is done.`,
  );
  const window = yield* electronWindow.create(
    {
      width: 440,
      height: 150,
      resizable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      title: PRODUCT_NAME,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: false,
      },
    },
    { auxiliary: true },
  );
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
:root{color-scheme:light dark}body{margin:0;padding:24px;font:13px/1.5 system-ui,sans-serif}h1{font-size:15px;margin:0 0 6px}p{margin:0;opacity:.7}
</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body></html>`;
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return window;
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
