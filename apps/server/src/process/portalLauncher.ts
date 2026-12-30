import {
  EDITORS,
  ExternalLauncherEditorSpawnError,
  ExternalLauncherRevealTargetMissingError,
  ExternalLauncherUnsupportedEditorError,
  LOCAL_FILE_LINK_SCHEMES,
  type EditorId,
  type LaunchEditorInput,
} from "@t3tools/contracts/editor";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// In the Flatpak sandbox the server can neither see nor start host editors, so it asks the
// desktop portal (xdg-desktop-portal's OpenURI interface) to open links, files and folders.
// The runtime ships gdbus; its `h` arguments pass the caller's own descriptors.

// Zed reads `zed://file/<path>:line:col` like VS Code. JetBrains has no confirmed local file
// link, so it is hidden with the editors that have no scheme.
const localFileLinkScheme = (id: EditorId): string | undefined => {
  if (id === "zed") return "zed";
  const editor = EDITORS.find((candidate) => candidate.id === id);
  return editor !== undefined &&
    "remoteScheme" in editor &&
    LOCAL_FILE_LINK_SCHEMES.includes(editor.remoteScheme)
    ? editor.remoteScheme
    : undefined;
};

// Clients fall back to the first entry, and an undetected list shouldn't default to Cursor.
export const PORTAL_EDITOR_IDS: ReadonlyArray<EditorId> = [
  "vscode",
  ...EDITORS.flatMap((editor) =>
    editor.id !== "vscode" &&
    (editor.id === "file-manager" || localFileLinkScheme(editor.id) !== undefined)
      ? [editor.id]
      : [],
  ),
];

const PORTAL_CALL = [
  "call",
  "--session",
  "--dest",
  "org.freedesktop.portal.Desktop",
  "--object-path",
  "/org/freedesktop/portal/desktop",
  "--method",
] as const;

/**
 * Whether the portal answers this server. The Flatpak's fence keeps the server off the session
 * bus, so there it doesn't; asking keeps the answer right if the fence ever lets it through.
 */
export const isPortalReachable = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      "gdbus",
      [
        ...PORTAL_CALL,
        "org.freedesktop.DBus.Properties.Get",
        "org.freedesktop.portal.OpenURI",
        "version",
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
    ),
  );
  return exitCode === 0;
}).pipe(
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => false),
  Effect.withSpan("portalLauncher.isPortalReachable"),
);

const TARGET_WITH_POSITION_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;

const positionSuffix = (input: LaunchEditorInput): { path: string; suffix: string } => {
  if (input.position !== undefined) {
    const { line, column } = input.position;
    if (line === undefined) return { path: input.cwd, suffix: "" };
    return { path: input.cwd, suffix: column === undefined ? `:${line}` : `:${line}:${column}` };
  }
  const match = TARGET_WITH_POSITION_PATTERN.exec(input.cwd);
  if (!match?.[1] || !match[2]) return { path: input.cwd, suffix: "" };
  return {
    path: match[1],
    suffix: match[3] === undefined ? `:${match[2]}` : `:${match[2]}:${match[3]}`,
  };
};

// A GVariant string literal: gdbus would otherwise parse an argument that happens to be valid
// GVariant text as something else.
const gvariantString = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

const runPortalCall = Effect.fn("portalLauncher.runPortalCall")(function* (
  editor: EditorId,
  target: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fail = (cause: unknown) =>
    new ExternalLauncherEditorSpawnError({ editor, target, command, args, cause });
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(command, args, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        // Timeout waits for scoped cleanup, even if the helper ignores SIGTERM.
        forceKillAfter: "1 second",
      }),
    )
    .pipe(
      // A portal that never answers, or a target swapped for a FIFO after the check, would hang.
      Effect.timeout("10 seconds"),
      Effect.mapError(fail),
    );
  if (exitCode !== 0) {
    return yield* fail(new Error(`${command} exited with status ${exitCode}`));
  }
});

// The portal takes a descriptor, not a path; the shell opens it as fd 3 for gdbus to pass on.
const openWithDescriptor = (
  editor: EditorId,
  method: "OpenDirectory" | "OpenFile",
  target: string,
) =>
  runPortalCall(editor, target, "sh", [
    "-c",
    `exec gdbus ${PORTAL_CALL.join(" ")} org.freedesktop.portal.OpenURI.${method} "" 3 "{}" 3<"$1"`,
    "sh",
    target,
  ]);

export const launchEditorThroughPortal = Effect.fn("portalLauncher.launchEditor")(function* (
  input: LaunchEditorInput,
) {
  // Private clones and override-mounted folders have the same path inside the sandbox and out.
  const { cwd } = input;
  const fileSystem = yield* FileSystem.FileSystem;

  if (input.editor === "file-manager") {
    // Opening a FIFO or device (an agent can make one in the workspace) blocks or has effects.
    const type = yield* fileSystem.stat(cwd).pipe(
      Effect.map((info) => info.type),
      Effect.orElseSucceed(() => undefined),
    );
    if (type !== "File" && type !== "Directory") {
      return yield* new ExternalLauncherRevealTargetMissingError({
        editor: input.editor,
        target: cwd,
      });
    }
    // OpenFile matches the host's xdg-open: a folder opens in the file manager, a file in its
    // app. OpenDirectory shows the item selected in its parent folder.
    return yield* openWithDescriptor(
      input.editor,
      input.reveal === true ? "OpenDirectory" : "OpenFile",
      cwd,
    );
  }

  const scheme = localFileLinkScheme(input.editor);
  if (scheme === undefined) {
    return yield* new ExternalLauncherUnsupportedEditorError({ editor: input.editor });
  }
  // An existing folder wins over a position: `build:2026` is a legal folder name.
  const isDirectory = yield* fileSystem.stat(cwd).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  const { path, suffix } = isDirectory
    ? // Without windowId=_blank, a VS Code folder link replaces the user's last active window.
      { path: cwd, suffix: scheme === "zed" ? "" : "?windowId=_blank" }
    : positionSuffix(input);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const url = `${scheme}://file${encodedPath}${suffix}`;
  const args = [
    ...PORTAL_CALL,
    "org.freedesktop.portal.OpenURI.OpenURI",
    "",
    gvariantString(url),
    "{}",
  ];
  yield* runPortalCall(input.editor, cwd, "gdbus", args);
});
