/**
 * What a hibernated VM was booted over. A restore reopens its files by path and keeps its boot
 * config, so it is only valid while a cold boot would use the same ones. Firecracker restores
 * only onto the host kernel and CPU that took the snapshot, which a reboot may change.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { DATA_DISK_CACHE_TYPE, DATA_DISK_DISCARD } from "./firecracker.ts";

const HibernationInputs = Schema.Struct({
  firecracker: Schema.String,
  kernel: Schema.String,
  rootfs: Schema.String,
  layer: Schema.String,
  agent: Schema.String,
  // Recorded only since setup images exist; a record without it booted without one.
  setup: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  // Recorded only since disks share their setup's home; a record without it booted without one.
  setupHome: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  claude: Schema.NullOr(Schema.String),
  // Recorded only since user config drives exist; a record without it booted without one.
  userConfig: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  dataDisk: Schema.String,
  // The snapshot's device state keeps the cache type it booted with.
  dataDiskCacheType: Schema.String,
  // Recorded only since the data disk takes discards; a record without it booted without them.
  dataDiskDiscard: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Recorded only since it is hidden; a snapshot without it keeps the CPUID that may show it.
  nestedVirtualization: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  vsockPath: Schema.String,
  bootArgs: Schema.String,
  vcpuCount: Schema.Int,
  memoryMib: Schema.Int,
  hostKernel: Schema.String,
  cpuModel: Schema.NullOr(Schema.String),
});
export type HibernationInputs = typeof HibernationInputs.Type;

const InputsJson = Schema.fromJsonString(HibernationInputs);
const encodeInputs = Schema.encodeEffect(InputsJson);
const decodeInputs = Schema.decodeUnknownEffect(InputsJson);
export const encodeHibernationInputs = (inputs: HibernationInputs) =>
  encodeInputs(inputs).pipe(Effect.orDie);

/**
 * A read-only file as a cold boot would open it. Image updates and Claude drives land by rename,
 * so any change gives a new inode; size and mtime catch a file rewritten in place. No path, so a
 * thread's hard link reads as the file it links. No device number: btrfs, overlay and NFS may
 * renumber it across reboots.
 */
const fileIdentity = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((info) => {
      const mtime = Option.getOrUndefined(info.mtime)?.getTime();
      const inode = Option.getOrUndefined(info.ino);
      return `${inode} ${info.size} ${mtime}`;
    }),
    Effect.orElseSucceed(() => "missing"),
  );

const cpuModel = (fs: FileSystem.FileSystem) =>
  fs.readFileString("/proc/cpuinfo").pipe(
    Effect.map((text) => /^(?:model name|CPU part)\s*:\s*(.*)$/mu.exec(text)?.[1] ?? null),
    Effect.orElseSucceed(() => null),
  );

export const hibernationInputs = Effect.fn("hibernationInputs")(function* (input: {
  readonly firecracker: string;
  readonly kernel: string;
  readonly rootfs: string;
  readonly layer: string;
  readonly agent: string;
  readonly setup: string | undefined;
  readonly setupHome: string | undefined;
  readonly claude: string | undefined;
  readonly userConfig: string | undefined;
  readonly dataDisk: string;
  readonly vsockPath: string;
  readonly bootArgs: string;
  readonly vcpuCount: number;
  readonly memoryMib: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  return {
    firecracker: yield* fileIdentity(fs, input.firecracker),
    kernel: yield* fileIdentity(fs, input.kernel),
    rootfs: yield* fileIdentity(fs, input.rootfs),
    layer: yield* fileIdentity(fs, input.layer),
    agent: yield* fileIdentity(fs, input.agent),
    setup: input.setup === undefined ? null : yield* fileIdentity(fs, input.setup),
    setupHome: input.setupHome === undefined ? null : yield* fileIdentity(fs, input.setupHome),
    claude: input.claude === undefined ? null : yield* fileIdentity(fs, input.claude),
    userConfig: input.userConfig === undefined ? null : yield* fileIdentity(fs, input.userConfig),
    dataDisk: input.dataDisk,
    dataDiskCacheType: DATA_DISK_CACHE_TYPE,
    dataDiskDiscard: DATA_DISK_DISCARD,
    nestedVirtualization: false,
    vsockPath: input.vsockPath,
    bootArgs: input.bootArgs,
    vcpuCount: input.vcpuCount,
    memoryMib: input.memoryMib,
    hostKernel: yield* HostProcess.KernelRelease,
    cpuModel: yield* cpuModel(fs),
  } satisfies HibernationInputs;
});

/**
 * Inputs only another version of the app or its VM image changes. Not `claude`: that also changes
 * with the provider instance, and while the host's version is unknown.
 */
const UPDATED_INPUTS: ReadonlySet<string> = new Set<keyof HibernationInputs>([
  "firecracker",
  "kernel",
  "rootfs",
  "agent",
  "dataDiskCacheType",
  "dataDiskDiscard",
  "nestedVirtualization",
]);
export const changedByUpdate = (changed: ReadonlyArray<string>) =>
  changed.some((input) => UPDATED_INPUTS.has(input));

/** The inputs that differ from `recorded`, or `record` when it can't be read. */
export const changedHibernationInputs = (recorded: string, current: HibernationInputs) =>
  decodeInputs(recorded).pipe(
    Effect.map((previous) => Struct.keys(current).filter((key) => previous[key] !== current[key])),
    Effect.orElseSucceed(() => ["record"]),
  );
