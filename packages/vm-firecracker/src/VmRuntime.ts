/**
 * A VM is named for the thread it was made for, and other threads can work in it. Callers get a
 * handle from `ensure` and run guest commands through it; how the host reaches the guest (the
 * guest agent over vsock) stays behind this interface.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  VmId,
  type VmAvailability,
  type VmFreshStart,
  type VmSettings,
  type VmSetup,
  type VmSetupMissing,
  type VmState,
  VmSetupRemoveError,
  VmUnavailableReason,
} from "@t3tools/contracts/vm";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Sink from "effect/Sink";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

const encoder = new TextEncoder();

/**
 * The image's layout (`packages/vm-firecracker/image`): the repository lives here, an overlay of the thread's
 * data disk over its read-only project layer.
 */
export const VM_GUEST_WORKSPACE = "/workspace";
/** The guest user `agent`'s home, also on the data disk. */
export const VM_GUEST_HOME = "/home/agent";
/** The user config drive's mount, whose `plugins/` the guest's Claude loads plugins from. */
export const VM_GUEST_USER_CONFIG = "/opt/claude-user";
export const VM_GUEST_USER_PLUGINS = `${VM_GUEST_USER_CONFIG}/plugins`;
/** What the guest holds in place of a credential; the host's proxy swaps in the real one. */
export const VM_GUEST_CREDENTIAL_PLACEHOLDER = "t3-vm-placeholder";
/**
 * The guest's only way out for clients that read proxy variables: its forwarder to the host's
 * proxy. Give it to every guest shell and agent; it names no credential.
 */
export const VM_GUEST_PROXY_ENV = {
  HTTP_PROXY: "http://127.0.0.1:3128",
  HTTPS_PROXY: "http://127.0.0.1:3128",
  NO_PROXY: "localhost,127.0.0.1,::1",
  // curl and wget read only these for http:// URLs, and would otherwise fail on DNS unseen.
  http_proxy: "http://127.0.0.1:3128",
  https_proxy: "http://127.0.0.1:3128",
  no_proxy: "localhost,127.0.0.1,::1",
  // Node's built-in fetch and http modules ignore the variables above without it.
  NODE_USE_ENV_PROXY: "1",
  // The system bundle, which holds the proxy's CA (`t3-ca-setup`), for clients that ship their
  // own roots (Node, Python's requests, uv) and would refuse intercepted hosts.
  NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
  REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
} as const;

/**
 * `VM_GUEST_PROXY_ENV` for a thread's processes. In a VM that is named for another thread, the
 * proxy's user name says which one they are, which every client that reads these variables sends
 * along. It is a claim, for attribution only: any process in the VM can make another.
 */
export const vmGuestProxyEnv = (
  threadId: ThreadId,
  vmId: VmId,
): Readonly<Record<string, string>> => {
  if (VmId.make(threadId) === vmId) return VM_GUEST_PROXY_ENV;
  const proxy = `http://${encodeURIComponent(threadId)}:t3@127.0.0.1:3128`;
  return {
    ...VM_GUEST_PROXY_ENV,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    // Git sends the user name only once a proxy asks for it, unless told how.
    GIT_HTTP_PROXY_AUTHMETHOD: "basic",
  };
};

/** The guest's forwarders to the host's proxy, which only its own processes may use. */
export const VM_GUEST_FORWARDER_PORTS: ReadonlySet<number> = new Set([80, 3128]);

// Stable and short: socket paths must fit in 107 bytes, and dev servers share a T3 home.
export function shortHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of encoder.encode(text)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * A VM's directory name under `<baseDir>/vm/threads` and `<baseDir>/vm/mirrors`. Thread
 * ids are client-chosen strings; anything but a plain name gets a hashed directory, and so does
 * one that looks like such a directory, or it would share it.
 */
export function threadDirectoryName(vmId: VmId): string {
  return /^(?!id-[0-9a-f]{16}$)[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(vmId)
    ? vmId
    : `id-${shortHash(vmId)}`;
}

/**
 * The host copy of a VM's guest `~/.claude` under the T3 home (`vm/mirrors`). It outlives
 * Delete VM and goes with its last thread.
 */
export const vmMirrorDirectory = (
  path: { readonly join: (...segments: ReadonlyArray<string>) => string },
  baseDir: string,
  vmId: VmId,
): string => path.join(baseDir, "vm", "mirrors", threadDirectoryName(vmId));

const LOGIN_VM = "\0login\0";
/**
 * The VM that holds a provider instance's sign-in and runs only its agent. It is no thread's: the
 * runtime hands it out through `loginVm` alone.
 */
export const loginVmId = (instanceId: string): VmId => VmId.make(LOGIN_VM + instanceId);
/** The provider instance whose login VM this is; undefined for a thread's VM. */
export const loginVmInstance = (vmId: VmId): string | undefined =>
  vmId.startsWith(LOGIN_VM) ? vmId.slice(LOGIN_VM.length) : undefined;

export interface VmCommand {
  /** Runs as the guest user `agent`. */
  readonly command: ReadonlyArray<string>;
  /**
   * Added to the guest's base environment (HOME, USER, LOGNAME, SHELL, PATH, LANG).
   * Nothing is inherited from the host.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** A guest directory; defaults to `/workspace`. */
  readonly cwd?: string;
}

export type VmSignal = "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP";

export interface VmExit {
  readonly code: number;
  /** The guest's signal number. */
  readonly signal: number | undefined;
  readonly lost?: true;
}

/** A guest process with stdio pipes. Closing its scope ends the guest process's whole session. */
export interface VmProcess {
  readonly stdin: Sink.Sink<void, Uint8Array, never, VmCommandError>;
  readonly stdout: Stream.Stream<Uint8Array, VmCommandError>;
  /** Kept in a small buffer that drops the oldest output when nothing reads it. */
  readonly stderr: Stream.Stream<Uint8Array, VmCommandError>;
  /** The guest command's exit code; 255 when the connection failed or a signal ended it. */
  readonly exitCode: Effect.Effect<number, VmCommandError>;
  /** How it ended: also the signal that ended it, or `lost` when its VM or connection went first. */
  readonly exit: Effect.Effect<VmExit, VmCommandError>;
  /** Signals every process in the guest command's session. */
  readonly kill: (signal?: VmSignal) => Effect.Effect<void, VmCommandError>;
}

/**
 * A guest process that outlives its VM's hibernations: the runtime reattaches it after each
 * restore. It ends with exit code 255 when its VM stops or boots without restoring.
 */
export interface VmPersistentProcess extends VmProcess {
  /** In its guest, where it leads a session of its own. Undefined when it isn't known any more. */
  readonly pid: Effect.Effect<number | undefined>;
  /**
   * Starts or restores its VM and holds it running until `idle`. False when the process ended,
   * or was lost because its VM stopped or booted without restoring.
   */
  readonly wake: Effect.Effect<boolean, VmCommandError>;
  /**
   * Asks a running guest whether it still has the process, and ends one it doesn't as lost. Its own
   * exit comes later, and only once nothing else in the guest holds its output open. True when the
   * guest doesn't answer.
   */
  readonly stillRuns: Effect.Effect<boolean>;
  /**
   * Its owner is idle: the process stops holding the VM running, and the VM hibernates now
   * unless something else holds it. A write restores the VM without holding it.
   */
  readonly idle: Effect.Effect<void>;
}

export interface VmExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface VmHandle {
  readonly vmId: VmId;
  /**
   * This `ensure` created the data disk: `/home/agent` starts empty, and `/workspace` shows the
   * project layer's detached checkout until the thread's branch is checked out.
   */
  readonly createdDisk: boolean;
  readonly spawn: (input: VmCommand) => Effect.Effect<VmProcess, VmError, Scope.Scope>;
  /** Holds the VM running from its start until its `idle`; it survives hibernations. */
  readonly spawnPersistent: (
    input: VmCommand,
  ) => Effect.Effect<VmPersistentProcess, VmError, Scope.Scope>;
  /** Output beyond 4 MiB per stream is dropped. */
  readonly exec: (
    input: VmCommand & { readonly stdin?: Uint8Array | string },
  ) => Effect.Effect<VmExecResult, VmError>;
  /** A login shell on a guest PTY, or `command` in its place; killing the returned process ends it. */
  readonly openPty: (input: {
    readonly command?: ReadonlyArray<string>;
    readonly cols: number;
    readonly rows: number;
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
  }) => Effect.Effect<PtyAdapter.PtyProcess, VmError>;
  /** Writes a file in the guest, replacing it, and creates its parent directories. */
  readonly copyIn: (
    input: { readonly guestPath: string } & (
      | { readonly data: Uint8Array }
      | { readonly hostPath: string }
    ),
  ) => Effect.Effect<void, VmError>;
  /**
   * Copies a host directory into the guest, where it appears only once all of it arrived. In a
   * guest directory that exists, a file is added when it is missing or empty there, and replaced
   * when it is a shorter `.jsonl`. Host symlinks are copied as links, never followed. With
   * `files`, paths in `hostPath`, only those are copied.
   */
  readonly copyInDirectory: (input: {
    readonly hostPath: string;
    readonly guestPath: string;
    readonly files?: ReadonlyArray<string>;
  }) => Effect.Effect<void, VmError>;
  /**
   * Replaces `hostPath` with the guest directory's regular files and folders. Guest
   * symlinks, links and special files are skipped; names leaving the target fail it.
   * `None` when the guest directory doesn't exist; `hostPath` is then left as it was.
   */
  readonly pull: (input: {
    readonly guestPath: string;
    readonly hostPath: string;
  }) => Effect.Effect<Option.Option<{ readonly files: number; readonly bytes: number }>, VmError>;
}

export class VmUnavailableError extends Schema.TaggedError<VmUnavailableError>()(
  "VmUnavailableError",
  {
    reason: VmUnavailableReason,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `VM isolation is not available on this server (${this.reason}).`;
  }
}

/** Another T3 server sharing this T3 home runs the thread's VM; this one never boots its disk. */
export class VmInUseError extends Schema.TaggedError<VmInUseError>()("VmInUseError", {
  vmId: Schema.String,
}) {
  override get message(): string {
    return `The VM of thread ${this.vmId} is running under another T3 server.`;
  }
}

export class VmBootError extends Schema.TaggedError<VmBootError>()("VmBootError", {
  vmId: Schema.String,
  /** Diagnostics only: which boot step failed. */
  stage: Schema.Literals(["disk", "start", "connect"]),
  cause: Schema.optional(Schema.Defect()),
  /** Replaces the message when the cause says more than serial.log would. */
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return (
      this.detail ??
      `The VM of thread ${this.vmId} failed to boot (${this.stage}). Its serial.log has details.`
    );
  }
}

export class VmNotRunningError extends Schema.TaggedError<VmNotRunningError>()(
  "VmNotRunningError",
  { vmId: Schema.String },
) {
  override get message(): string {
    return `The VM of thread ${this.vmId} is no longer running.`;
  }
}

export class VmCommandError extends Schema.TaggedError<VmCommandError>()("VmCommandError", {
  vmId: Schema.String,
  operation: Schema.Literals(["spawn", "exec", "openPty", "copyIn", "pull", "kill"]),
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const exit = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    return `A ${this.operation} in the VM of thread ${this.vmId} failed${exit}.`;
  }
}

export class VmPullError extends Schema.TaggedError<VmPullError>()("VmPullError", {
  vmId: Schema.String,
  reason: Schema.Literals(["unsafe-path", "too-large", "invalid-archive", "timeout"]),
}) {
  override get message(): string {
    return `Copying files out of the VM of thread ${this.vmId} failed (${this.reason}).`;
  }
}

export class VmDeleteError extends Schema.TaggedError<VmDeleteError>()("VmDeleteError", {
  vmId: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The VM of thread ${this.vmId} could not be deleted.`;
  }
}

/** The removal of a provider whose login VM is still there. */
export class VmLoginDeleteError extends Schema.TaggedError<VmLoginDeleteError>()(
  "VmLoginDeleteError",
  {
    instanceId: Schema.String,
    /** Whether the removal was saved: then the VM goes at the server's next start at the latest. */
    saved: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The VM with the sign-in of ${this.instanceId} could not be deleted.`;
  }
}

export type VmError =
  | VmUnavailableError
  | VmBootError
  | VmInUseError
  | VmNotRunningError
  | VmCommandError
  | VmPullError;

/** What the server tells the runtime: where VM state lives and the current VM settings. */
export class VmRuntimeConfig extends Context.Service<
  VmRuntimeConfig,
  {
    /** The T3 home: images are in `<baseDir>/vm/images`, thread VMs live in `<baseDir>/vm/threads`. */
    readonly baseDir: string;
    /** Identifies the owning server in pid records, since dev servers can share a T3 home. */
    readonly stateDir: string;
    readonly settings: Effect.Effect<VmSettings>;
    /**
     * Whether a provider instance is in the settings, also with an entry that is invalid. Fails while
     * they can't be read. An instance that isn't there gets no login VM; unset, all are.
     */
    readonly hasProviderInstance?: (instanceId: string) => Effect.Effect<boolean, Error>;
    /** How long the server stop waits for VMs to hibernate (15 seconds by default). */
    readonly shutdownLimit?: Duration.Duration;
    /** Called as a server stop starts to hibernate VMs, before whatever stops the server gives up. */
    readonly onShutdownSave?: () => void;
    /** The server's release track, whose apt suite the VM launcher comes from; unset, stable. */
    readonly aptSuite?: "stable" | "nightly";
  }
>()("@t3tools/vm-firecracker/VmRuntime/VmRuntimeConfig") {}

/**
 * Receives guest-initiated connections on the proxy vsock port (the guest's forwarders
 * on 127.0.0.1:3128 and :80). Without one, the runtime does not listen and the guest's
 * connections are refused.
 */
export const VmProxyHandler = Context.Reference<
  ((connection: VmProxyConnection) => Effect.Effect<void>) | undefined
>("t3/vm/VmProxyHandler", { defaultValue: () => undefined });

/** When the proxy's CA was made (epoch milliseconds): a VM saved earlier trusts another one. */
export const VmProxyCaMadeAt = Context.Reference<number>("t3/vm/VmProxyCaMadeAt", {
  defaultValue: () => 0,
});

export interface VmProxyConnection {
  readonly vmId: VmId;
  readonly socket: Socket.Socket;
  /** Whether the connection keeps an idle VM from hibernating; it does until told otherwise. */
  readonly holdsVm: (holds: boolean) => void;
  /**
   * From the VM that makes a project's setup image for `vmId`'s start: it gets the
   * thread's allowlist and credentials, and no route but the CA's.
   */
  readonly setup?: true;
}

export interface VmThreadRepository {
  /** The host repository's git directory, which its layers are kept under. */
  readonly gitDirectory: string;
  /** The thread's branch. */
  readonly branch: string;
  /**
   * What the git route serves the thread, as a repository on disk for as long as the scope, and
   * the commit to check out. Undefined when it serves no branch. `partial` when the project is a
   * partial clone, whose missing files the host doesn't fetch for it.
   */
  readonly served: Effect.Effect<
    { readonly directory: string; readonly commit: string; readonly partial?: boolean } | undefined,
    PlatformError.PlatformError,
    Scope.Scope
  >;
  /** The thread's project's VM setup; absent without a project. */
  readonly setup?: VmProjectSetup;
}

/** Where a thread's committed setup can come from, as the git route has them of the remote. */
export interface VmSetupCommits {
  /** Where the thread's branch starts in a new VM; undefined when it is nowhere to be found. */
  readonly start: string | undefined;
  /** The default branch's commit; undefined when nothing says which branch that is. */
  readonly defaultBranch: string | undefined;
}

/** What a project's setup image is made from. */
export interface VmProjectSetup {
  /** Keys its images, so projects on one repository never share one. */
  readonly projectId: string;
  /** One of them has the committed setup and every file a setup copies. Read when it is linked. */
  readonly commits: Effect.Effect<VmSetupCommits>;
  /** The project settings' setup, whose script runs after the committed one. */
  readonly settings?: VmSetup;
  /** What the setup may reach for this thread now; it can change while one is made. */
  readonly access: Effect.Effect<VmSetupAccess>;
}

export interface VmSetupAccess {
  /**
   * Keyed by a secret, since it stands for credentials too. Keys images as well: one made with
   * more hosts or credentials must not reach a thread with less, nor one with less stand in for it.
   */
  readonly key: string;
  /** The access is the thread's own, so few other threads would ever get its images. */
  readonly own: boolean;
  /** Whether all the setup sent since went out with this access. Forgets what it sent. */
  readonly kept: Effect.Effect<boolean>;
}

/**
 * The repository a thread's new data disk is layered over. Without one (the default) the runtime
 * creates no disk.
 */
export const VmRepositorySource = Context.Reference<
  (vmId: VmId) => Effect.Effect<VmThreadRepository | undefined>
>("t3/vm/VmRepositorySource", { defaultValue: () => () => Effect.undefined });

/**
 * The Claude drive a thread's VM boots with: a read-only squashfs holding `claude`, mounted at
 * /opt/claude. Without one (the default) the VM has no Claude. A failure's message is the boot's.
 */
export const VmClaudeSource = Context.Reference<
  (vmId: VmId) => Effect.Effect<string | undefined, { readonly message: string }>
>("t3/vm/VmClaudeSource", { defaultValue: () => () => Effect.undefined });

/**
 * The user config drive a thread's VM boots with, after Claude's: the user's `CLAUDE.md`, skills
 * and plugins (`claudeUserConfig.ts`). Only a VM with Claude gets one. Without one (the default,
 * or the setting off) the guest sees none of the user's config.
 */
export const VmUserConfigSource = Context.Reference<
  (vmId: VmId) => Effect.Effect<string | undefined>
>("t3/vm/VmUserConfigSource", { defaultValue: () => () => Effect.undefined });

/**
 * What a VM start waits for before it boots: undefined while the image is current, otherwise the
 * image's build. Fails, as the build can, when the image can't be made current. Without
 * `buildsMissing`, a missing image file makes VM threads unavailable instead. `progress` is the
 * percent of the running build's download so far, undefined while unknown.
 */
export const VmImageGate = Context.Reference<{
  readonly buildsMissing: boolean;
  readonly wait: Effect.Effect<
    Effect.Effect<void, { readonly message: string }> | undefined,
    { readonly message: string }
  >;
  readonly progress: Stream.Stream<number | undefined>;
}>("t3/vm/VmImageGate", {
  defaultValue: () => ({
    buildsMissing: false,
    wait: Effect.undefined,
    progress: Stream.empty,
  }),
});

const notProvided = new VmUnavailableError({ reason: "unsupported-platform" });

/** Only a sandboxed server's VMs run through a VM setup the user installed on the host. */
export const NO_VM_SETUP = "This server runs VMs without a VM setup to remove.";

export interface VmSetupRemake {
  readonly vmId: VmId;
  readonly missing?: VmSetupMissing;
}

export interface VmFreshStarted extends VmFreshStart {
  readonly vmId: VmId;
}

export interface VmEnsureOptions {
  /**
   * What must be there once the VM's earlier stops and deletes are done, or `ensure` fails with
   * `VmNotRunningError`: `memory`, a VM that runs or hibernates, for no cold boot; `disk`, also a
   * stopped one, for no new disk. Asking `state` first can't tell: a stop may already be waiting.
   */
  readonly needs?: "memory" | "disk";
}

export class VmRuntime extends Context.Reference<{
  /** Checked on each read: KVM, the image files and host tools can change at any time. */
  readonly availability: Effect.Effect<VmAvailability>;
  /**
   * Boots the thread's VM, or reuses it, creating its data disk on first use over its project's
   * layer (from `VmRepositorySource`).
   */
  readonly ensure: (vmId: VmId, options?: VmEnsureOptions) => Effect.Effect<VmHandle, VmError>;
  /**
   * Boots a provider instance's login VM, or reuses it. It has its own disk and program drive, and
   * nothing of a project. It never hibernates: once no process holds it, it shuts down. Refused
   * once the instance is removed.
   */
  readonly loginVm: (instanceId: string) => Effect.Effect<VmHandle, VmError>;
  /** Whether the instance's login VM has a disk, which has the sign-in on it. Starts nothing. */
  readonly hasLoginVm: (instanceId: string) => Effect.Effect<boolean>;
  /**
   * Runs `save`, which removes the instance, then deletes its login VM with the sign-in. A caller that
   * leaves ends neither. What a failure or the server's end leaves goes at the next start, or before
   * an instance with the same id gets a login VM. A `save` that fails deletes nothing.
   */
  readonly deleteLoginVm: <A, E>(
    instanceId: string,
    save: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | VmLoginDeleteError>;
  /**
   * What a guest command printed, from a VM that runs already: it neither wakes one nor keeps it
   * from hibernating. Undefined without a running VM, and when the command failed, took longer than
   * two seconds or printed more than 1 MiB.
   */
  readonly peek: (vmId: VmId, input: VmCommand) => Effect.Effect<string | undefined>;
  /** Shuts the VM down, and drops what a hibernated one kept in memory; its disk stays. */
  readonly stop: (vmId: VmId) => Effect.Effect<void>;
  /**
   * Stops the VM and removes its disk, keys and layer link. The next `ensure` starts from scratch.
   * `state` then reads `deleted` if it had a disk, unless `forget` (its last thread goes too).
   */
  readonly delete: (
    vmId: VmId,
    options?: { readonly forget?: true },
  ) => Effect.Effect<void, VmDeleteError>;
  /** The current state, then every change. */
  readonly state: (vmId: VmId) => Stream.Stream<VmState>;
  /**
   * Every cold boot of an existing disk whose setup had to be made again: with `missing` when the
   * VM started without one.
   */
  readonly setupRemakes: Stream.Stream<VmSetupRemake>;
  /**
   * Every cold boot of a VM that lost what ran in it without `stop`: its snapshot no longer fit or
   * didn't load, expired or had no room, or the VM or its server died. Not after a hibernate that
   * found nothing running but Claude.
   */
  readonly freshStarts: Stream.Stream<VmFreshStarted>;
  /**
   * A sandboxed server's Remove VM setup: kills every VM, then its host VM broker deletes the VM
   * folder (disks, images, layers) and uninstalls itself. Every VM then reads as not created.
   */
  readonly removeSetup: Effect.Effect<void, VmSetupRemoveError>;
}>("t3/vm/VmRuntime", {
  // Fails closed: a server or test harness without the real runtime runs no VM.
  defaultValue: () => ({
    availability: Effect.succeed({ available: false, reason: "unsupported-platform" }),
    ensure: () => Effect.fail(notProvided),
    loginVm: () => Effect.fail(notProvided),
    hasLoginVm: () => Effect.succeed(false),
    deleteLoginVm: (_instanceId, save) => save,
    peek: () => Effect.undefined,
    stop: () => Effect.void,
    delete: () => Effect.void,
    state: () => Stream.make({ status: "absent" }),
    setupRemakes: Stream.empty,
    freshStarts: Stream.empty,
    removeSetup: Effect.fail(new VmSetupRemoveError({ detail: NO_VM_SETUP })),
  }),
}) {}
