// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem can't open a file without following links or waiting on a FIFO.
import * as NodeFS from "node:fs";

import {
  type AppSshFiles,
  appSshArgs,
  appSshFiles,
  FLATPAK_SSH_AUTH_SOCKET,
  prepareAppSsh,
} from "@t3tools/ssh/appIdentity";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const MAX_IDENTITY_BYTES = 16 * 1024;

const readPlainFile = (file: string): Buffer | null => {
  let fd: number | undefined;
  try {
    const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFS.constants;
    fd = NodeFS.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const info = NodeFS.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_IDENTITY_BYTES) return null;
    const contents = Buffer.alloc(MAX_IDENTITY_BYTES + 1);
    const length = NodeFS.readSync(fd, contents, 0, contents.length, 0);
    return length > MAX_IDENTITY_BYTES ? null : contents.subarray(0, length);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
};

class IdentityCopyError extends Schema.TaggedError<IdentityCopyError>()("IdentityCopyError", {
  cause: Schema.Defect(),
}) {}

/**
 * Takes over the key the sandboxed server shows the user to add to their hosts. The server's folder
 * may hold anything, so ssh itself opens nothing there: a FIFO would hang it, a link to
 * `/dev/zero` in place of the `.pub` would fill the memory.
 */
const copyIdentity = (from: AppSshFiles, to: AppSshFiles) =>
  Effect.try({
    try: () => {
      const identity = readPlainFile(from.identity);
      if (identity === null) {
        NodeFS.rmSync(to.identity, { force: true });
        return;
      }
      // Replaced in one step, for an ssh that is reading it.
      const next = `${to.identity}.new`;
      NodeFS.writeFileSync(next, identity, { mode: 0o600 });
      NodeFS.renameSync(next, to.identity);
    },
    catch: (cause) => new IdentityCopyError({ cause }),
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not copy the app's SSH key.", { cause })),
  );

/**
 * The ssh files of a desktop whose server runs in the Flatpak sandbox. An ssh config can run
 * programs, and here they would run outside the gateway's fence, so everything ssh reads or runs is
 * in Electron's user data, which the fence hides from the server. Only the key is shared.
 */
export const resolveSandboxSsh = Effect.fn("desktop.ssh.resolveSandboxSsh")(function* (input: {
  readonly baseDir: string;
  readonly homeDirectory: string;
  readonly userDataPath: string;
}) {
  const path = yield* Path.Path;
  const files = appSshFiles(path, input.userDataPath);
  yield* prepareAppSsh(files).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not prepare the app's ssh config.", cause)),
  );
  return {
    clientArgs: [
      ...appSshArgs(files),
      // By name: an inherited SSH_AUTH_SOCK may be a path where the server can listen.
      "-o",
      `IdentityAgent=${FLATPAK_SSH_AUTH_SOCKET}`,
    ],
    sshDirectory: files.directory,
    knownHosts: path.join(input.homeDirectory, ".ssh", "known_hosts"),
    refreshIdentity: copyIdentity(appSshFiles(path, input.baseDir), files),
  };
});
