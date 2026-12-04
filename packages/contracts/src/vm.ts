import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedString } from "./baseSchemas.ts";

const VmVcpuCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }));
const VmMemoryMib = Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 1_048_576 }));
const VmDiskGib = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_384 }));
const VmIdleTimeoutMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }));

/** Firecracker VMs for VM-isolated threads. Empty paths use the images directory's default file names. */
export const VmSettings = Schema.Struct({
  /** Empty uses `<T3 home>/vm/images`, where `vp run vm:image` writes. */
  imagesDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  rootfsPath: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  kernelPath: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  firecrackerPath: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  vcpuCount: VmVcpuCount.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
  memoryMib: VmMemoryMib.pipe(Schema.withDecodingDefault(Effect.succeed(4096))),
  /** Applies when a thread's data disk is created; existing disks keep their size. */
  diskGib: VmDiskGib.pipe(Schema.withDecodingDefault(Effect.succeed(20))),
  /** A VM with no agent, terminal or command running stops after this long. */
  idleTimeoutMinutes: VmIdleTimeoutMinutes.pipe(Schema.withDecodingDefault(Effect.succeed(10))),
});
export type VmSettings = typeof VmSettings.Type;

export const VmSettingsPatch = Schema.Struct({
  imagesDirectory: Schema.optionalKey(TrimmedString),
  rootfsPath: Schema.optionalKey(TrimmedString),
  kernelPath: Schema.optionalKey(TrimmedString),
  firecrackerPath: Schema.optionalKey(TrimmedString),
  vcpuCount: Schema.optionalKey(VmVcpuCount),
  memoryMib: Schema.optionalKey(VmMemoryMib),
  diskGib: Schema.optionalKey(VmDiskGib),
  idleTimeoutMinutes: Schema.optionalKey(VmIdleTimeoutMinutes),
});

export const VmUnavailableReason = Schema.Literals([
  "unsupported-platform",
  "kvm-unavailable",
  "rootfs-missing",
  "kernel-missing",
  "firecracker-missing",
  "host-tool-missing",
]);
export type VmUnavailableReason = typeof VmUnavailableReason.Type;

/** Whether this server can run VM threads; `detail` names the missing file, tool or device. */
export const VmAvailability = Schema.Struct({
  available: Schema.Boolean,
  reason: Schema.optionalKey(VmUnavailableReason),
  detail: Schema.optionalKey(Schema.String),
});
export type VmAvailability = typeof VmAvailability.Type;
