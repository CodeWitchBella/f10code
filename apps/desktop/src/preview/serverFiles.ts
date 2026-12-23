// oxlint-disable effecttsgo/node-builtin-import -- Checks files through open descriptors, which FileSystem has no way to do.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

/**
 * Main reads and writes files for the server: uploads into a page, and downloads out of one. In the
 * Flatpak main can open more than the fenced server, so each path is checked on the open descriptor,
 * where no link can be swapped afterwards, and the page gets a copy made from it.
 */
export interface ServerFiles {
  /** Copies of `paths` that only main can change, in one folder to remove when done. */
  readonly stageUploads: (
    paths: ReadonlyArray<string>,
  ) => Promise<{ readonly folder: string; readonly paths: ReadonlyArray<string> }>;
  /** Where main saves a download first. */
  readonly downloadPath: () => string;
  /** Copies a finished download to `name` in the server's `directory`. */
  readonly deliver: (saved: string, directory: string, name: string) => Promise<void>;
  readonly remove: (path: string) => Promise<void>;
}

export interface ServerFilesInput {
  /** Main's own; whatever an earlier run left in it is removed. */
  readonly stagingDirectory: string;
  /** Folders with nothing for the server in them, except where a `shared` one is inside. */
  readonly privateDirectories: ReadonlyArray<string>;
  /** Folders the server writes. */
  readonly sharedDirectories: ReadonlyArray<string>;
}

// Files the kernel or other programs offer main by name, which main's own rights decide.
/** For all files of one upload. A sparse file of any size costs the server nothing, a copy does. */
const MAX_UPLOAD_BYTES = 4 * 1024 ** 3;

const SYSTEM_ROOTS = new Set(["/proc", "/sys", "/dev", "/run"]);

const identity = (path: string) =>
  NodeFSP.stat(path).then(
    ({ dev, ino }) => `${dev}:${ino}`,
    () => undefined,
  );

export const createServerFiles = (input: ServerFilesInput): ServerFiles => {
  const ready = NodeFSP.rm(input.stagingDirectory, { recursive: true, force: true }).then(() =>
    NodeFSP.mkdir(input.stagingDirectory, { recursive: true, mode: 0o700 }),
  );
  ready.catch(() => undefined);

  // By inode, since the sandbox has the same folders at two paths (`/var/config`, `~/.var/app/…`).
  const reach = async (handle: NodeFSP.FileHandle) => {
    const [shared, hidden] = await Promise.all(
      [input.sharedDirectories, input.privateDirectories].map(
        async (paths) => new Set(await Promise.all(paths.map(identity))),
      ),
    );
    let at = await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`);
    // A file with no name left, or that never had one, such as memory another program shares with main.
    const { dev, ino } = await handle.stat();
    if ((await identity(at)) !== `${dev}:${ino}`) return "private";
    for (;;) {
      const id = await identity(at);
      if (id !== undefined && shared!.has(id)) return "shared";
      if ((id !== undefined && hidden!.has(id)) || SYSTEM_ROOTS.has(at)) return "private";
      const parent = NodePath.dirname(at);
      if (parent === at) return "other";
      at = parent;
    }
  };

  /** Copies `path` into `folder` when it is at most `allowed` bytes. */
  const stageUpload = async (path: string, folder: string, allowed: number) => {
    const { O_RDONLY, O_NONBLOCK, COPYFILE_EXCL, COPYFILE_FICLONE_FORCE } = NodeFS.constants;
    const handle = await NodeFSP.open(path, O_RDONLY | O_NONBLOCK);
    try {
      const stats = await handle.stat();
      const { size } = stats;
      if (!stats.isFile()) throw new Error("Only single files can be uploaded.");
      if ((await reach(handle)) === "private") throw new Error("The app doesn't share this file.");
      if (size > allowed) throw new Error("Uploads are limited to 4 GB at a time.");
      const checked = `/proc/self/fd/${handle.fd}`;
      const copy = NodePath.join(folder, NodePath.basename(path));
      const cloned = await NodeFSP.copyFile(
        checked,
        copy,
        COPYFILE_EXCL | COPYFILE_FICLONE_FORCE,
      ).then(
        () => true,
        () => false,
      );
      // Stops at the size checked, however much the server adds meanwhile.
      if (!cloned)
        await NodeStreamPromises.pipeline(
          size === 0 ? [] : NodeFS.createReadStream(checked, { end: size - 1 }),
          NodeFS.createWriteStream(copy, { flags: "wx" }),
        );
      return { copy, size };
    } finally {
      await handle.close();
    }
  };

  const remove = (path: string) => NodeFSP.rm(path, { recursive: true, force: true });

  return {
    stageUploads: async (paths) => {
      await ready;
      const folder = await NodeFSP.mkdtemp(NodePath.join(input.stagingDirectory, "upload-"));
      try {
        const staged: Array<string> = [];
        let allowed = MAX_UPLOAD_BYTES;
        for (const [index, path] of paths.entries()) {
          // A folder each: two files can share a name, and the page sees the name.
          const own = NodePath.join(folder, String(index));
          await NodeFSP.mkdir(own);
          const { copy, size } = await stageUpload(path, own, allowed);
          staged.push(copy);
          allowed -= size;
        }
        return { folder, paths: staged };
      } catch (cause) {
        await remove(folder);
        throw cause;
      }
    },
    downloadPath: () =>
      NodePath.join(input.stagingDirectory, `download-${NodeCrypto.randomUUID()}`),
    deliver: async (saved, directory, name) => {
      const { O_RDONLY, O_DIRECTORY } = NodeFS.constants;
      const handle = await NodeFSP.open(directory, O_RDONLY | O_DIRECTORY);
      try {
        if ((await reach(handle)) !== "shared") throw new Error("Not one of the server's folders.");
        // Exclusive, so a link waiting under this name is refused, not followed.
        await NodeFSP.copyFile(
          saved,
          `/proc/self/fd/${handle.fd}/${NodePath.basename(name)}`,
          NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE,
        );
      } finally {
        await handle.close();
      }
    },
    remove,
  };
};
