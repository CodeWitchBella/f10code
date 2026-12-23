// oxlint-disable effecttsgo/node-builtin-import -- An fsync before the rename has no FileSystem equivalent.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { readServerFile } from "./readServerFile.ts";

class SandboxImportError extends Schema.TaggedError<SandboxImportError>()("SandboxImportError", {
  file: Schema.String,
  cause: Schema.Defect(),
}) {}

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
      const contents = yield* readServerFile(source).pipe(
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
