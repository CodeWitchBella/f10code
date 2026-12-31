/**
 * The agents' histories that the host keeps a copy of, in the VM's mirror, so that a thread goes on
 * after its disk is gone. A guest wrote them: the host never reads one, and only the same VM gets
 * it back. Codex's SQLite files stay out, since it makes them again from these.
 */
import type { VmId } from "@t3tools/contracts/vm";
import {
  VM_GUEST_HOME,
  type VmHandle,
  vmMirrorDirectory,
  VmRuntime,
} from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

const CODEX_HOME = `${VM_GUEST_HOME}/.codex`;

/** `sentinel` is there once an agent of that kind ran on the disk, whose history is the newer one. */
export const VM_HISTORIES = [
  {
    agent: "claude",
    guest: `${VM_GUEST_HOME}/.claude`,
    sentinel: `${VM_GUEST_HOME}/.claude/projects`,
    mirror: "",
    folders: ["tasks", "projects"],
  },
  {
    agent: "codex",
    guest: CODEX_HOME,
    sentinel: `${CODEX_HOME}/sessions`,
    mirror: "codex",
    folders: ["archived_sessions", "sessions"],
  },
] as const;

/**
 * In a mirror whose VM's disk has everything that the mirror had when the disk was made. Without
 * it, the guest's history may be the shorter one, so nothing is copied out of the VM.
 */
export const restoredMarker = (path: Path.Path, mirrorDirectory: string) =>
  path.join(mirrorDirectory, ".restored");

/** Whether a VM's history may take the place of the one in its mirror. */
export const mayReplaceMirror = Effect.fnUntraced(function* (mirrorDirectory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const restored = yield* fileSystem
    .exists(restoredMarker(yield* Path.Path, mirrorDirectory))
    .pipe(Effect.orElseSucceed(() => false));
  if (!restored) {
    yield* Effect.logWarning("Kept the host's copy of a VM's histories: they aren't back in it", {
      mirrorDirectory,
    });
  }
  return restored;
});

/** Copies Codex's history out of a VM. One that fails keeps the last copy. */
export const makeSaveCodexHistory = Effect.gen(function* () {
  const runtime = yield* VmRuntime;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const { guest, mirror, folders } = VM_HISTORIES[1];
  return Effect.fn("VmHistory.saveCodex")(
    function* (vmId: VmId) {
      const mirrorDirectory = vmMirrorDirectory(path, baseDir, vmId);
      if (!(yield* mayReplaceMirror(mirrorDirectory))) return;
      const handle = yield* runtime.ensure(vmId, { needs: "disk" });
      for (const folder of folders) {
        yield* handle.pull({
          guestPath: `${guest}/${folder}`,
          hostPath: path.join(mirrorDirectory, mirror, folder),
        });
      }
    },
    (effect, vmId) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((cause) =>
          Effect.logWarning("Could not copy Codex's history out of a VM", { vmId, cause }),
        ),
      ),
  );
});

/** NUL after each: the free bytes, then of each folder that is there its path and its files' sizes. */
const LIST_SCRIPT = `printf '%s\\0' "$(df -B1 --output=avail -- "$HOME" | tail -n 1)"
for folder; do
  if [ -d "$folder" ]; then
    printf '%s\\0' "$folder"
    find "$folder/" ! -type d -printf '%s %p\\0'
  fi
done`;
const LIST_TIMEOUT = "1 minute";

type VmHistoryFolder = Effect.Success<ReturnType<typeof readVmHistories>>[number];

/**
 * What a copy of these folders into the guest would change there, by the rule of
 * `VmHandle.copyInDirectory`, and the room it takes. A guest that lies, or has more files than an
 * `exec` answers, gets more copied than it needs, which that rule makes harmless.
 */
export const missingInGuest = Effect.fn("VmHistory.missingInGuest")(function* (
  handle: VmHandle,
  folders: ReadonlyArray<VmHistoryFolder>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listed = yield* handle
    .exec({
      command: ["/bin/sh", "-c", LIST_SCRIPT, "sh", ...folders.map(({ guestPath }) => guestPath)],
      cwd: VM_GUEST_HOME,
    })
    .pipe(Effect.interruptible, Effect.timeoutOption(LIST_TIMEOUT));
  const [free = "", ...records] = Option.match(listed, {
    onNone: () => [],
    onSome: ({ stdout }) => stdout.split("\0"),
  });
  const guestSizes = new Map<string, number>();
  for (const record of records) {
    const [, size, name] = /^(\d+) (.*)$/su.exec(record) ?? [];
    if (name === undefined) guestSizes.set(record, 0);
    else guestSizes.set(name, Number(size));
  }
  let bytes = 0;
  const copies = yield* Effect.forEach(folders, ({ hostPath, guestPath }) =>
    Effect.gen(function* () {
      const files: Array<string> = [];
      for (const name of yield* fileSystem.readDirectory(hostPath, { recursive: true })) {
        const file = yield* fileSystem.stat(path.join(hostPath, name));
        if (file.type === "Directory") continue;
        const size = Number(file.size);
        const guestSize = guestSizes.get(`${guestPath}/${name}`) ?? 0;
        if (guestSize > 0 && !(name.endsWith(".jsonl") && size > guestSize)) continue;
        if (size === 0 && guestSizes.has(`${guestPath}/${name}`)) continue;
        files.push(name);
        bytes += (Math.ceil(size / 4096) + 1) * 4096;
      }
      // The whole folder, which then appears in one step.
      if (!guestSizes.has(guestPath)) return [{ hostPath, guestPath }];
      return files.length === 0 ? [] : [{ hostPath, guestPath, files }];
    }).pipe(
      // Such as a name that isn't UTF-8, which only `tar` can read.
      Effect.orElseSucceed(() => [{ hostPath, guestPath }]),
    ),
  );
  return { copies: copies.flat(), bytes, free: free.trim() === "" ? undefined : Number(free) };
});

/** The histories in a VM's mirror, each folder with its place in the guest. */
export const readVmHistories = Effect.fn("VmHistory.read")(function* (mirrorDirectory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = yield* Effect.forEach(VM_HISTORIES, ({ agent, guest, mirror, folders }) =>
    Effect.filter(
      folders.map((folder) => ({
        agent,
        hostPath: path.join(mirrorDirectory, mirror, folder),
        guestPath: `${guest}/${folder}`,
      })),
      ({ hostPath }) => fileSystem.exists(hostPath).pipe(Effect.orElseSucceed(() => false)),
    ),
  );
  return found.flat();
});
