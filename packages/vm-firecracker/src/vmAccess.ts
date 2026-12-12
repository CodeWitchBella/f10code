/**
 * What an isolated VM's own uid may use. Every file in its slot directory stays the user's; while the
 * VM runs, POSIX ACL entries name its uid on exactly its own disk, logs, snapshot files and socket
 * directory, and are stripped again once it stops. Node has no ACL API, so each step is one
 * `setfacl --restore` of the whole set, which also fixes the files' modes.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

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

  // `-P`: a link anywhere in a path fails it, rather than being followed.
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

  // setfacl stops at a missing file; none of these is in a folder the VM can write.
  const existing = (files: VmFiles) =>
    Effect.filter([files.hibernation, files.run, ...files.readWrite], (file) =>
      fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
    );

  const grantVm = Effect.fn("VmAccess.grantVm")(function* (files: VmFiles, ids: VmIds) {
    yield* apply("grant", grantSpec(files, yield* existing(files), ids));
  });

  /** The files a snapshot writes, made since the VM started; `run` stays restricted. */
  const grantSnapshot = Effect.fn("VmAccess.grantSnapshot")(function* (files: VmFiles, ids: VmIds) {
    yield* apply("grant", grantSpec(files, yield* existing(files), ids, "keep"));
  });

  /** Fails unless each of `sockets` is a socket the VM's uid owns, not a link it put there. */
  const restrictRun = Effect.fn("VmAccess.restrictRun")(function* (
    run: string,
    sockets: ReadonlyArray<string>,
    ids: VmIds,
  ) {
    for (const name of sockets) {
      const socket = path.join(run, name);
      const info = yield* fs.lstat(socket).pipe(Effect.option);
      const owned =
        Option.isSome(info) &&
        info.value.type === "Socket" &&
        Option.getOrUndefined(info.value.uid) === ids.vmUid;
      if (!owned) return yield* new VmAccessError({ step: "restrict-run", socket });
    }
    yield* apply("restrict-run", restrictRunSpec(run, ids));
  });

  const revokeVm = Effect.fn("VmAccess.revokeVm")(function* (files: VmFiles) {
    if (!(yield* fs.exists(files.directory).pipe(Effect.orElseSucceed(() => false)))) return;
    yield* apply("revoke", revokeSpec(files, yield* existing(files)));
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
