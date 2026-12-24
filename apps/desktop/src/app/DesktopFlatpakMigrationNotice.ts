import { HOME_DIRECTORY_NAME, PRODUCT_NAME } from "@t3tools/shared/distribution";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

/**
 * A Flatpak whose server moved into the sandbox gets a new home, so nothing from its host-server
 * days carries over. Its window data (Electron's userData, in the app's own config folder) stays,
 * which tells an update from a new install. A marker there records the decision, so the notice shows
 * at most once and never on an install that started sandboxed.
 */
const MARKER = "flatpak-sandbox-notice";

const writeMarker = Effect.fn("desktop.flatpakMigrationNotice.writeMarker")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(environment.mainPrivateDir, { recursive: true });
  yield* fs.writeFileString(path.join(environment.mainPrivateDir, MARKER), "");
}, Effect.ignore);

export const isDue = Effect.fn("desktop.flatpakMigrationNotice.isDue")(function* (
  userDataPath: string,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.serverInFlatpakSandbox) return false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  if (yield* exists(path.join(environment.mainPrivateDir, MARKER))) return false;
  // Where it was before; the server can write it there, which hides or shows a notice at most.
  if (yield* exists(path.join(environment.stateDir, MARKER))) return false;
  // Checked before Electron gets this userData path: this run can't have written it yet.
  if (yield* exists(path.join(userDataPath, "Local State"))) return true;
  yield* writeMarker();
  return false;
});

export const show = Effect.fn("desktop.flatpakMigrationNotice.show")(function* () {
  const dialog = yield* ElectronDialog.ElectronDialog;
  const home = `~/${HOME_DIRECTORY_NAME}`;
  const detail = [
    m(
      msg`Nothing from the earlier version carried over: its threads, projects, settings and sign-ins stay in ${{ home }}, which the sandbox can't read. Threads and terminals on your computer are gone here; this app runs agents only in VM threads.`,
    ),
    m(
      msg`Sign in to Claude again. Your Claude settings, MCP servers and skills from your computer don't carry over either.`,
    ),
    m(
      msg`For threads on your computer and your earlier data, install the F10 Code server on this computer (the f10code-server package, or install.sh), which uses ${{ home }}, and add it here as a remote environment.`,
    ),
  ].join("\n\n");
  yield* dialog
    .showMessageBox({
      type: "info",
      title: PRODUCT_NAME,
      message: m(msg`T3 Code now runs in a sandbox`),
      detail,
      buttons: [m(msg("OK"))],
      defaultId: 0,
      noLink: true,
    })
    .pipe(Effect.ignore);
  yield* writeMarker();
});
