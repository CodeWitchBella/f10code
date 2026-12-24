// oxlint-disable effecttsgo/node-builtin-import -- FileSystem can't open a file without following links or waiting on a pipe.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export class ServerFileReadError extends Schema.TaggedError<ServerFileReadError>()(
  "ServerFileReadError",
  { file: Schema.String, missing: Schema.Boolean, cause: Schema.Defect() },
) {}

const MAX_BYTES = 16 * 1024 * 1024;

const readRegularFile = async (file: string, linkFlag: number) => {
  const { O_RDONLY, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(file, O_RDONLY | O_NONBLOCK | linkFlag);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Not a regular file.");
    const chunks: Array<Buffer> = [];
    let size = 0;
    // Counted while reading, as the file can grow meanwhile.
    for await (const chunk of handle.createReadStream({ autoClose: false, end: MAX_BYTES })) {
      size += (chunk as Buffer).length;
      if (size > MAX_BYTES) throw new Error("The file is too large.");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await handle.close();
  }
};

/**
 * Reads a file from a folder the server writes. In the Flatpak that server isn't trusted: a pipe or
 * device in the file's place would never answer, and a link could name one of main's own files.
 */
export const readServerFile = Effect.fn("desktop.readServerFile")(function* (file: string) {
  const { serverInFlatpakSandbox } = yield* DesktopEnvironment.DesktopEnvironment;
  return yield* Effect.tryPromise({
    try: () => readRegularFile(file, serverInFlatpakSandbox ? NodeFS.constants.O_NOFOLLOW : 0),
    catch: (cause) =>
      new ServerFileReadError({
        file,
        missing: cause instanceof Error && "code" in cause && cause.code === "ENOENT",
        cause,
      }),
  });
});
