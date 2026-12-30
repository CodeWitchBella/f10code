/**
 * What an isolated VM's own uid may use: its files stay the user's, and ACL entries name its uid on
 * exactly its own while it runs. Each step is one `setfacl --restore` of the whole set (Node has no
 * ACL API); one naming the uid runs through `HostCommand`, as a server's fence doesn't map it.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { HostCommand, INPUT_FILE, parseStats, statCommand, unanswered } from "./hostCommand.ts";
import { THREAD_SETUP_FILE } from "./projectLayers.ts";
import type { VmBrokerClient } from "./vmBroker.ts";

export class VmAccessError extends Schema.TaggedError<VmAccessError>()("VmAccessError", {
  step: Schema.Literals(["grant", "restrict-run", "revoke"]),
  /** A socket in `run/` that isn't one the VM's uid bound. */
  socket: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Number),
  /** Why the host VM broker refused or couldn't set it. */
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.socket !== undefined) {
      return `${this.socket} is not a socket the VM's own uid bound.`;
    }
    const exit = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    const detail = this.detail === undefined ? "" : ` ${this.detail}`;
    return `Could not set an isolated VM's file access (${this.step})${exit}.${detail}`;
  }
}

/** A slot directory's files the VM's uid gets an entry on, if they exist. */
export interface VmFiles {
  readonly directory: string;
  readonly hibernation: string;
  /** Its disk, logs and snapshot files. */
  readonly readWrite: ReadonlyArray<string>;
  /** Where Firecracker binds its sockets. */
  readonly run: string;
}

export interface VmIds {
  /** The user, who owns every file. */
  readonly owner: number;
  readonly vmUid: number;
}

/** Fixed: it runs outside the server, where the server's own PATH says nothing. */
const SETFACL = "/usr/bin/setfacl";
const S_IFMT = 0o170000;
const S_IFSOCK = 0o140000;

/** getfacl's quoting: every byte but printable ASCII, and the backslash, as `\ooo`. */
const quote = (file: string) =>
  Array.from(new TextEncoder().encode(file), (byte) =>
    byte > 0x20 && byte < 0x7f && byte !== 0x5c
      ? String.fromCharCode(byte)
      : `\\${byte.toString(8).padStart(3, "0")}`,
  ).join("");

type Acl = readonly [file: string, entries: ReadonlyArray<string>];

/** `entries` are the whole ACL: what isn't listed is removed, the default ACL included. */
const restoreSpec = (acls: ReadonlyArray<Acl>) =>
  acls.map(([file, entries]) => `# file: ${quote(file)}\n${entries.join("\n")}\n\n`).join("");

// group:: stays empty: systemd chmods the slot directory 0710 on each start, which with an ACL sets
// only the mask, so the user's group never gets in.
const ownerOnly = (owner: string): ReadonlyArray<string> => [
  `user::${owner}`,
  "group::---",
  "other::---",
];
const withVm = (owner: string, vmUid: number, vm: string) => [
  `user::${owner}`,
  `user:${vmUid}:${vm}`,
  "group::---",
  `mask::${vm}`,
  "other::---",
];
// Sockets Firecracker binds there (mode 0770 under the unit's UMask) inherit the user's entry, so
// the server can connect; the server's proxy socket inherits the VM's.
const runDefaults = ({ owner, vmUid }: VmIds) => [
  "default:user::rwx",
  `default:user:${owner}:rwx`,
  `default:user:${vmUid}:rwx`,
  "default:group::---",
  "default:mask::rwx",
  "default:other::---",
];

/**
 * While the VM runs: it enters its directory and `hibernation`, uses its files and, unless `run` is
 * `keep` (a grant once the guest runs), binds in `run`.
 */
export const grantSpec = (
  files: VmFiles,
  existing: ReadonlyArray<string>,
  ids: VmIds,
  run: "grant" | "keep" = "grant",
) =>
  restoreSpec([
    [files.directory, withVm("rwx", ids.vmUid, "--x")],
    ...(existing.includes(files.hibernation)
      ? [[files.hibernation, withVm("rwx", ids.vmUid, "--x")] as const]
      : []),
    ...files.readWrite
      .filter((file) => existing.includes(file))
      .map((file) => [file, withVm("rw-", ids.vmUid, "rw-")] as const),
    ...(run === "grant"
      ? [[files.run, [...withVm("rwx", ids.vmUid, "rwx"), ...runDefaults(ids)]] as const]
      : []),
  ]);

/** Once both sockets are bound, before the guest runs: the VM can no longer add or swap any. */
export const restrictRunSpec = (run: string, ids: VmIds) =>
  restoreSpec([
    [
      run,
      [
        "user::rwx",
        `user:${ids.vmUid}:r-x`,
        "group::---",
        "mask::r-x",
        "other::---",
        ...runDefaults(ids),
      ],
    ],
  ]);

/**
 * Owner only again. The slot directory keeps an empty mask, so systemd's chmod at the next start
 * opens nothing to the user's group.
 */
export const revokeSpec = (files: VmFiles, existing: ReadonlyArray<string>) =>
  restoreSpec([
    [files.directory, [...ownerOnly("rwx"), "mask::---"]],
    ...[files.hibernation, files.run]
      .filter((directory) => existing.includes(directory))
      .map((directory) => [directory, ownerOnly("rwx")] as const),
    ...files.readWrite
      .filter((file) => existing.includes(file))
      .map((file) => [file, ownerOnly("rw-")] as const),
  ]);

export const makeVmAccess = Effect.fnUntraced(function* (setfacl: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const host = yield* HostCommand;
  const provideFiles = Effect.provideContext(
    Context.make(FileSystem.FileSystem, fs).pipe(Context.add(Path.Path, path)),
  );

  // `-P` refuses links only from acl 2.4 on: Ubuntu 26.04's 2.3.2 follows them, so `real` looks first.
  const setNaming = Effect.fnUntraced(function* (
    step: VmAccessError["step"],
    spec: string,
    then: ReadonlyArray<ReadonlyArray<string>> = [],
  ) {
    const run = yield* host
      .run([[SETFACL, "-P", `--restore=${INPUT_FILE}`], ...then], spec)
      .pipe(provideFiles);
    const detail = unanswered(run);
    if (run.type !== "exited") return yield* new VmAccessError({ step, detail: `${detail}.` });
    return run;
  });

  const grant = Effect.fnUntraced(function* (spec: string) {
    const { code } = yield* setNaming("grant", spec);
    if (code !== 0) return yield* new VmAccessError({ step: "grant", exitCode: code ?? undefined });
  });

  // Names no uid, so it works from here, and while the user manager itself is stopping.
  const apply = Effect.fnUntraced(function* (step: VmAccessError["step"], spec: string) {
    const exitCode = yield* spawner
      .exitCode(
        ChildProcess.make(setfacl, ["-P", "--restore=-"], {
          env: { PATH: "/usr/bin:/bin" },
          extendEnv: false,
          stdin: Stream.encodeText(Stream.make(spec)),
        }),
      )
      .pipe(Effect.mapError((cause) => new VmAccessError({ step, cause })));
    if (exitCode !== 0) return yield* new VmAccessError({ step, exitCode });
  });

  const look = (file: string) =>
    fs.lstat(file).pipe(Effect.option, Effect.map(Option.getOrUndefined));

  /**
   * The slot's files that exist (setfacl stops at a missing one), once each is known to be the
   * user's own folder or file under one name. None is in a folder the VM can write, so none can
   * become a link after.
   */
  const real = Effect.fnUntraced(function* (files: VmFiles, ids: VmIds) {
    const folders = [files.directory, files.hibernation, files.run];
    const found: Array<string> = [];
    for (const file of [...folders, ...files.readWrite]) {
      const info = yield* look(file);
      if (info === undefined) continue;
      const own =
        Option.contains(info.uid, ids.owner) &&
        (folders.includes(file)
          ? info.type === "Directory"
          : info.type === "File" && Option.contains(info.nlink, 1n));
      if (!own) {
        return yield* new VmAccessError({
          step: "grant",
          detail: `${file} is a link, or not the server's user's own.`,
        });
      }
      found.push(file);
    }
    return found;
  });

  /** What to revoke: a grant never went through a link, so a revoke leaves links alone. */
  const unlinked = Effect.fnUntraced(function* (files: VmFiles) {
    const folders = yield* Effect.filter([files.hibernation, files.run], (folder) =>
      look(folder).pipe(Effect.map((info) => info?.type === "Directory")),
    );
    const readWrite = yield* Effect.filter(files.readWrite, (file) =>
      path.dirname(file) === files.hibernation && !folders.includes(files.hibernation)
        ? Effect.succeed(false)
        : look(file).pipe(Effect.map((info) => info?.type === "File")),
    );
    return [...folders, ...readWrite];
  });

  const grantVm = Effect.fn("VmAccess.grantVm")(function* (files: VmFiles, ids: VmIds) {
    yield* grant(grantSpec(files, yield* real(files, ids), ids));
  });

  /** The files a snapshot writes, made since the VM started; `run` stays restricted. */
  const grantSnapshot = Effect.fn("VmAccess.grantSnapshot")(function* (files: VmFiles, ids: VmIds) {
    yield* grant(grantSpec(files, yield* real(files, ids), ids, "keep"));
  });

  /**
   * Fails unless each of `sockets` is a socket the VM's uid owns, not a link it put there. Closed
   * first, then checked: once `run` is closed, what the check saw can't be swapped.
   */
  const restrictRun = Effect.fn("VmAccess.restrictRun")(function* (
    run: string,
    sockets: ReadonlyArray<string>,
    ids: VmIds,
  ) {
    const step = "restrict-run";
    const paths = sockets.map((name) => path.join(run, name));
    // stat fails on a missing one, whose name its answer then lacks.
    for (const socket of paths) {
      const info = yield* fs.lstat(socket).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "Socket") {
        return yield* new VmAccessError({ step, socket });
      }
    }
    const { code, stdout } = yield* setNaming(step, restrictRunSpec(run, ids), [
      statCommand(paths),
    ]);
    const stats = code === 0 ? parseStats(stdout, paths.length) : undefined;
    if (stats === undefined) {
      return yield* new VmAccessError({ step, exitCode: code ?? undefined });
    }
    const foreign = paths.find(
      (_, index) => stats[index]?.uid !== ids.vmUid || (stats[index].mode & S_IFMT) !== S_IFSOCK,
    );
    if (foreign !== undefined) return yield* new VmAccessError({ step, socket: foreign });
  });

  const revokeVm = Effect.fn("VmAccess.revokeVm")(function* (files: VmFiles) {
    if ((yield* look(files.directory))?.type !== "Directory") return;
    yield* apply("revoke", revokeSpec(files, yield* unlinked(files)));
  });

  return { grantVm, grantSnapshot, restrictRun, revokeVm };
});

export type VmAccess = Effect.Success<ReturnType<typeof makeVmAccess>>;

/** An isolated VM as the host VM broker knows it: its unit, its slot, and the files it grants. */
export interface SlotVm {
  readonly unit: string;
  readonly slot: number;
  readonly files: VmFiles;
}

/**
 * A sandboxed server's access for `vm`. Only the host can name the VM's uid in an ACL (the sandbox
 * maps no other uid), so grants go to the broker, which opens the slot's fixed files itself and
 * checks `run`'s sockets (`slot_acl.rs`). Revoking names no uid and stays `local`.
 */
export const brokerVmAccess = (broker: VmBrokerClient, local: VmAccess, vm: SlotVm): VmAccess => {
  const send = (
    request:
      | { readonly op: "grantVm" | "grantSnapshot"; readonly writableSetup: boolean }
      | { readonly op: "restrictRun" },
    step: VmAccessError["step"],
  ) =>
    broker.call({ ...request, unit: vm.unit, slot: vm.slot }).pipe(
      Effect.mapError((cause) => new VmAccessError({ step, detail: cause.message, cause })),
      Effect.flatMap((reply) =>
        reply.type === "done"
          ? Effect.undefined
          : Effect.fail(new VmAccessError({ step, detail: `The broker answered ${reply.type}.` })),
      ),
    );
  // The broker grants exactly the slot's own files, which `vm.files` lists, and a setup build's
  // output after them when asked.
  const withSetup: VmFiles = {
    ...vm.files,
    readWrite: [...vm.files.readWrite, `${vm.files.directory}/${THREAD_SETUP_FILE}`],
  };
  const grant = (op: "grantVm" | "grantSnapshot", files: VmFiles) => {
    const sent = JSON.stringify(files);
    if (sent === JSON.stringify(vm.files)) return send({ op, writableSetup: false }, "grant");
    if (sent === JSON.stringify(withSetup)) return send({ op, writableSetup: true }, "grant");
    return Effect.fail(
      new VmAccessError({
        step: "grant",
        detail: `The host VM broker grants only a slot's own files: ${files.readWrite
          .filter((file) => !withSetup.readWrite.includes(file))
          .join(", ")}.`,
      }),
    );
  };
  return {
    grantVm: (files) => grant("grantVm", files),
    grantSnapshot: (files) => grant("grantSnapshot", files),
    restrictRun: (run) =>
      run === vm.files.run
        ? send({ op: "restrictRun" }, "restrict-run")
        : Effect.fail(
            new VmAccessError({
              step: "restrict-run",
              detail: `The host VM broker restricts only ${vm.files.run}.`,
            }),
          ),
    revokeVm: local.revokeVm,
  };
};
