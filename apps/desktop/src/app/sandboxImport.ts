// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW reads and an fsync before the rename have no FileSystem equivalent.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

class SandboxImportError extends Schema.TaggedError<SandboxImportError>()("SandboxImportError", {
  file: Schema.String,
  cause: Schema.Defect(),
}) {}

const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

// The server owns this folder: a link could name a file of main's, a pipe would never answer.
const readPlainFile = (file: string) =>
  Effect.tryPromise({
    try: () => readRegularFile(file),
    catch: (cause) => new SandboxImportError({ file, cause }),
  });
const readRegularFile = async (file: string) => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_IMPORT_BYTES) {
      throw new Error(`${file} is not a regular file of a sane size`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
};

const writeDurably = (file: string, contents: string) =>
  Effect.tryPromise({
    try: () => replaceFile(file, contents),
    catch: (cause) => new SandboxImportError({ file, cause }),
  });
// Synced first: after a power cut an empty new file would hide the old one.
const replaceFile = async (target: string, contents: string) => {
  const temporary = `${target}.${process.pid}.import.tmp`;
  try {
    const handle = await NodeFSP.open(temporary, "w", 0o600);
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(temporary, target);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
};

/** One empty file per import that is over, so the server can't offer a file for a second one. */
const DONE_FOLDER = "imported";

/**
 * Once, whether or not there is a file, moves one of main's files out of the sandboxed server's folder.
 * The server could write it, so `convert` picks what to keep (null: nothing; a failure: retry on the
 * next start), and it runs before the server starts unless `convert` can tell main wrote the file.
 */
export const importFromServerState = Effect.fn("desktop.sandboxImport.importFromServerState")(
  function* <E, R>(input: {
    readonly name: string;
    readonly convert: (contents: string) => Effect.Effect<string | null, E, R>;
  }) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (!environment.serverInFlatpakSandbox) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(environment.mainPrivateDir, input.name);
    const source = path.join(environment.stateDir, input.name);
    const exists = (file: string) =>
      fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
    const doneFolder = path.join(environment.mainPrivateDir, DONE_FOLDER);
    const done = path.join(doneFolder, input.name);
    if (yield* exists(done)) return;
    if (!(yield* exists(target)) && (yield* exists(source))) {
      const contents = yield* readPlainFile(source).pipe(
        Effect.catch((cause) =>
          // The old file stays where it is, for a downgrade.
          Effect.logWarning("Could not read a file to move out of the server's folder.", {
            source,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      const kept = contents === null ? null : yield* input.convert(contents);
      if (kept !== null) {
        const written = yield* fileSystem
          .makeDirectory(environment.mainPrivateDir, { recursive: true })
          .pipe(
            Effect.andThen(writeDurably(target, kept)),
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("Could not move a file out of the server's folder.", {
                target,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (!written) return;
      }
    }
    yield* fileSystem.makeDirectory(doneFolder, { recursive: true }).pipe(
      Effect.andThen(fileSystem.writeFileString(done, "")),
      Effect.catch((cause) =>
        Effect.logWarning("Could not note that a file was moved.", { done, cause }),
      ),
    );
  },
);
