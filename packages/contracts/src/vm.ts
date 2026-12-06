import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId, TrimmedString } from "./baseSchemas.ts";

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
  /** Every worktree launch on this server starts a VM thread, whichever client or agent asked. */
  worktreeMeansVm: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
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
  worktreeMeansVm: Schema.optionalKey(Schema.Boolean),
});

export const VM_HOST_NAME_MAX_LENGTH = 253;
export const VM_NETWORK_ALLOWLIST_MAX_ENTRIES = 200;

/** How the proxy and clients compare host names and allowlist entries. */
export function normalizeVmHostName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/u, "");
}

/** T3 Code's own guest routes, which no allowlist entry may name. */
export function isVmInternalHostName(name: string): boolean {
  return name === "t3.internal" || name.endsWith(".t3.internal");
}

// A host name, or `*.` and one for the names below it. No IP literals, ports or single labels.
const VmNetworkAllowlistEntry = Schema.String.check(
  Schema.isMaxLength(VM_HOST_NAME_MAX_LENGTH),
  Schema.isPattern(
    /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu,
  ),
);

/** Hosts a VM thread's guest may reach with `CONNECT host:443`; everything else is blocked. */
export const VmNetworkAllowlist = Schema.Array(VmNetworkAllowlistEntry).check(
  Schema.isMaxLength(VM_NETWORK_ALLOWLIST_MAX_ENTRIES),
);

export const VmUnavailableReason = Schema.Literals([
  "unsupported-platform",
  "kvm-unavailable",
  "rootfs-missing",
  "kernel-missing",
  "firecracker-missing",
  "host-tool-missing",
]);
export type VmUnavailableReason = typeof VmUnavailableReason.Type;

/**
 * Every T3 MCP tool a VM thread may list or call. Each acts on the calling thread alone and
 * reaches nothing on the host; every other tool, including any added later, is refused.
 */
export const VM_THREAD_TOOLS: ReadonlySet<string> = new Set([
  "send_to_user",
  "t3_submit_output",
  "t3_background_wait",
]);

/**
 * The server's upkeep of its default VM image, absent while it is current or the images are the
 * user's own. VM starts wait for an update; the next start retries a `failed` one, and none can
 * start while it is `outdated`. `detail`: the error, or the missing tool.
 */
export const VmImageStatus = Schema.Struct({
  status: Schema.Literals(["updating", "failed", "outdated"]),
  detail: Schema.optionalKey(Schema.String),
});
export type VmImageStatus = typeof VmImageStatus.Type;

/** Whether this server can run VM threads; `detail` names the missing file, tool or device. */
export const VmAvailability = Schema.Struct({
  available: Schema.Boolean,
  reason: Schema.optionalKey(VmUnavailableReason),
  detail: Schema.optionalKey(Schema.String),
  image: Schema.optionalKey(VmImageStatus),
});
export type VmAvailability = typeof VmAvailability.Type;

/**
 * A thread's VM, derived from its disk and process, never persisted (see
 * `docs/internals/18_vm-threads.md`). `absent`: no disk, never made or deleted.
 */
export const VmState = Schema.Struct({
  status: Schema.Literals(["absent", "stopped", "starting", "running", "stopping"]),
  /** What a start waits for: `image`, the server rebuilding the VM image. */
  waitingFor: Schema.optionalKey(Schema.Literals(["image"])),
  /** On `stopped`: it saved its memory, and the next start resumes what it was running. */
  hibernated: Schema.optionalKey(Schema.Literal(true)),
  /** Why the last boot failed or the VM stopped by itself; cleared by the next boot. */
  failure: Schema.optionalKey(
    Schema.Struct({
      stage: Schema.Literals(["in-use", "disk", "start", "connect", "exited"]),
      message: Schema.String,
    }),
  ),
});
export type VmState = typeof VmState.Type;

export const VmThreadInput = Schema.Struct({ threadId: ThreadId });

/** The thread's agent is working in its VM; the VM was left as it was. */
export class ThreadVmRunActiveError extends Schema.TaggedError<ThreadVmRunActiveError>()(
  "ThreadVmRunActiveError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This thread's agent is working in its VM. Stop the turn first.";
  }
}

export class ThreadVmStopError extends Schema.TaggedError<ThreadVmStopError>()(
  "ThreadVmStopError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to stop the thread's VM.";
  }
}

export class ThreadVmDeleteError extends Schema.TaggedError<ThreadVmDeleteError>()(
  "ThreadVmDeleteError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to delete the thread's VM.";
  }
}
