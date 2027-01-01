import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { GUEST_ARCHITECTURE } from "./guestArchitecture.ts";

/**
 * By default the guest writes new files out only after 30 s, but ext4 journals their names at
 * once, so a killed VM's last files came back empty.
 */
const WRITEBACK_ARGS =
  "sysctl.vm.dirty_writeback_centisecs=100 sysctl.vm.dirty_expire_centisecs=100";

/**
 * Guest contract (`../image/*.mount`): no NIC; only data disk vdb is writable. `reboot=k` ends
 * Firecracker on guest shutdown; x86_64's SendCtrlAltDel needs the i8042 keyboard. systemd
 * holds mounts after 5 mount table changes a second, a 1 s boot stall; init gets `SYSTEMD_*` as env.
 */
export const BOOT_ARGS = `console=ttyS0 quiet reboot=k panic=1 i8042.noaux i8042.nomux i8042.dumbkbd init=/lib/systemd/systemd SYSTEMD_DEFAULT_MOUNT_RATE_LIMIT_BURST=100 ${WRITEBACK_ARGS}`;

/**
 * A VM over its project's setup image (vde): `t3-init` makes the root a read-only
 * overlay of the image's changes over the image, then starts systemd.
 */
export const SETUP_LAYER_BOOT_ARGS = `${BOOT_ARGS.replace("init=/lib/systemd/systemd", "init=/usr/local/sbin/t3-init")} t3.setup=layer`;

/** With the drive a disk's home folder starts from, which `t3-claude-generator` lays under it. */
export const SETUP_HOME_BOOT_ARG = "t3.home=overlay";

/** The VM that runs a project's setup: vde is the writable drive its image goes to. */
export const SETUP_BUILD_BOOT_ARGS = `${BOOT_ARGS} t3.setup=build`;

/**
 * For a login VM, which may use all of the computer's memory: systemd would give `/tmp` half of it. And
 * freed memory goes back to the host in blocks of 64 KiB. Of the usual 2 MiB, ended agents leave too few whole.
 */
export const LOGIN_VM_BOOT_ARGS = [
  "systemd.mount-extra=tmpfs:/tmp:tmpfs:mode=1777,nosuid,nodev,size=1G,nr_inodes=1m",
  "page_reporting.page_reporting_order=4",
].join(" ");

/**
 * Firecracker's default, Unsafe, never offers the guest a flush, so a host crash can lose writes
 * the guest's ext4 believes durable. Only the data disk is writable; read-only drives have
 * nothing to flush.
 */
export const DATA_DISK_CACHE_TYPE = "Writeback";

/**
 * Firecracker punches what the guest discards out of the disk's file (`mnt-data.mount`), so what
 * a VM deletes gives its space back to the host.
 */
export const DATA_DISK_DISCARD = true;

/**
 * Hides VMX (Intel) and SVM (AMD) from the guest, which Firecracker 1.19 passes on from a host whose
 * KVM nests. KVM then refuses the guest its own VMs, and with them much of KVM's code. Both CPUID
 * leaves exist on either vendor. Firecracker's next release hides them itself: drop this then.
 */
const CPU_CONFIG = {
  cpuid_modifiers: [
    { leaf: "0x1", bitmap: `0b${"x".repeat(26)}0${"x".repeat(5)}` },
    { leaf: "0x80000001", bitmap: `0b${"x".repeat(29)}0${"x".repeat(2)}` },
  ].map(({ leaf, bitmap }) => ({
    leaf,
    subleaf: "0x0",
    flags: 0,
    modifiers: [{ register: "ecx", bitmap }],
  })),
};

/** Guest connections to host CID 2 on this port arrive at `<vsock path>_3128`. */
export const PROXY_VSOCK_PORT = 3128;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const decoder = new TextDecoder();

// Writes one request on a Unix socket and reads until `isComplete` or the peer closes. Untraced:
// a boot polls the guest through it every 50 ms, and the boot's span covers that.
const converse = Effect.fnUntraced(function* (
  socketPath: string,
  request: string,
  isComplete: (text: string) => boolean,
) {
  const socket = yield* NodeSocket.makeNet({ path: socketPath, openTimeout: "1 second" });
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  yield* writer.write(request);
  let text = "";
  while (!isComplete(text)) {
    for (const chunk of yield* reader.pull) {
      text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    }
  }
  return text;
}, Effect.scoped);

const encoder = new TextEncoder();

// Firecracker sends a body (a JSON fault message) only with a refusal, sized by its Content-Length.
const fullAnswer = (text: string) => {
  const headersEnd = text.indexOf("\r\n\r\n");
  if (headersEnd < 0) return false;
  const length = /\r\ncontent-length: *(\d+)/iu.exec(text.slice(0, headersEnd))?.[1];
  return encoder.encode(text.slice(headersEnd + 4)).length >= Number(length ?? 0);
};

/** One call to Firecracker's API socket: whether it answered 2xx. A refusal's answer is logged. */
const callApi = Effect.fnUntraced(function* (
  apiSocket: string,
  method: "PUT" | "PATCH",
  route: string,
  payload: object,
) {
  const body = yield* encodeJson(payload).pipe(Effect.orDie);
  const request = [
    `${method} ${route} HTTP/1.1`,
    "Host: localhost",
    "Content-Type: application/json",
    `Content-Length: ${encoder.encode(body).length}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
  const answer = yield* converse(apiSocket, request, fullAnswer);
  if (/^HTTP\/1\.[01] 2\d\d/u.test(answer)) return true;
  yield* Effect.logWarning("Firecracker refused an API call", {
    route,
    answer: answer.slice(answer.indexOf("\r\n\r\n") + 4),
  });
  return false;
});

/** Whether Firecracker's API socket takes requests yet. Untraced like `converse`. */
export const apiAnswers = Effect.fnUntraced(
  function* (apiSocket: string) {
    const request = "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    return yield* converse(apiSocket, request, fullAnswer);
  },
  Effect.as(true),
  Effect.timeout("1 second"),
  Effect.orElseSucceed(() => false),
);

/** Asks the guest to shut down cleanly; Firecracker exits once it has. */
export const sendCtrlAltDel = Effect.fn("VmRuntime.sendCtrlAltDel")(
  (apiSocket: string) => callApi(apiSocket, "PUT", "/actions", { action_type: "SendCtrlAltDel" }),
  Effect.timeout("1 second"),
  Effect.orElseSucceed(() => false),
);

/** Stops or restarts the guest's vCPUs; a paused guest runs nothing and opens no connection. */
export const setVmPaused = Effect.fn("VmRuntime.setVmPaused")(
  (apiSocket: string, paused: boolean) =>
    callApi(apiSocket, "PATCH", "/vm", { state: paused ? "Paused" : "Resumed" }),
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => false),
);

/** A hibernated VM: its device state and its memory, as Firecracker wrote them. */
export interface VmSnapshotFiles {
  readonly state: string;
  readonly memory: string;
}

/**
 * Writes a paused VM's snapshot. A `Diff` writes only the pages dirtied since boot or the last
 * snapshot, so its memory file must be that of the VM's load or last snapshot, or none after a cold boot.
 */
export const createSnapshot = Effect.fn("VmRuntime.createSnapshot")(
  (apiSocket: string, files: VmSnapshotFiles, type: "Full" | "Diff") =>
    callApi(apiSocket, "PUT", "/snapshot/create", {
      snapshot_type: type,
      snapshot_path: files.state,
      mem_file_path: files.memory,
    }),
  Effect.timeout("5 minutes"),
  Effect.orElseSucceed(() => false),
);

/**
 * Loads a snapshot into a Firecracker started without a config, leaving the guest paused. The
 * memory file is mapped privately: the guest's writes never reach it.
 */
export const loadSnapshot = Effect.fn("VmRuntime.loadSnapshot")(
  (apiSocket: string, files: VmSnapshotFiles) =>
    callApi(apiSocket, "PUT", "/snapshot/load", {
      snapshot_path: files.state,
      mem_backend: { backend_type: "File", backend_path: files.memory },
      track_dirty_pages: true,
      resume_vm: false,
    }),
  Effect.timeout("30 seconds"),
  Effect.orElseSucceed(() => false),
);

/**
 * The bucket starts full and refills in a century, so it caps a process's serial output: a guest
 * that floods its console must not fill the host disk.
 */
const SERIAL_LOG_LIMIT = { size: 8 * 1024 * 1024, refill_time: 3_153_600_000_000 };

/**
 * Pre-boot only and not kept in a snapshot, so every boot and restore sends it. Firecracker opens
 * the file without truncating it.
 */
export const configureSerial = Effect.fn("VmRuntime.configureSerial")(
  (apiSocket: string, outPath: string) =>
    callApi(apiSocket, "PUT", "/serial", {
      serial_out_path: outPath,
      rate_limiter: SERIAL_LOG_LIMIT,
    }),
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => false),
);

/** A cold boot's configuration; paths are relative to Firecracker's working directory. */
export interface VmBootConfig {
  readonly kernel: string;
  readonly rootfs: string;
  readonly dataDisk: string;
  readonly layer: string;
  readonly agent: string;
  /** The project's setup image, or the setup build's writable output; `bootArgs` must say which. */
  readonly setup?: { readonly path: string; readonly writable: boolean } | undefined;
  /** The setup image the disk was made with, for its home folder; `bootArgs` must say it is there. */
  readonly setupHome?: string | undefined;
  readonly claude: string | undefined;
  /** The user's Claude config; only after Claude's, whose drive the guest finds it by. */
  readonly userConfig?: string | undefined;
  readonly bootArgs: string;
  readonly vcpuCount: number;
  readonly memoryMib: number;
  /** The host gets back what the guest frees. Not for a VM that hibernates: it becomes part of the snapshot. */
  readonly returnsMemory?: boolean;
  readonly guestCid: number;
  readonly vsockPath: string;
}

/**
 * Configures a fresh Firecracker, which binds the vsock socket, without starting its guest:
 * whether every call was accepted.
 */
export const configureVm = Effect.fn("VmRuntime.configureVm")(
  function* (apiSocket: string, config: VmBootConfig) {
    const drive = (id: string, file: string, root = false) => ({
      drive_id: id,
      path_on_host: file,
      is_root_device: root,
      is_read_only: true,
    });
    const calls: ReadonlyArray<readonly [string, object]> = [
      [
        "/machine-config",
        {
          vcpu_count: config.vcpuCount,
          mem_size_mib: config.memoryMib,
          track_dirty_pages: true,
        },
      ],
      ...(GUEST_ARCHITECTURE === "x64" ? [["/cpu-config", CPU_CONFIG] as const] : []),
      ["/boot-source", { kernel_image_path: config.kernel, boot_args: config.bootArgs }],
      ["/drives/rootfs", drive("rootfs", config.rootfs, true)],
      [
        "/drives/data",
        {
          drive_id: "data",
          path_on_host: config.dataDisk,
          is_root_device: false,
          is_read_only: false,
          cache_type: DATA_DISK_CACHE_TYPE,
          discard: DATA_DISK_DISCARD,
        },
      ],
      ["/drives/layer", drive("layer", config.layer)],
      // Before Claude's, which the runtime's own tests leave out: mounts name drives by order.
      ["/drives/agent", drive("agent", config.agent)],
      ...(config.setup === undefined
        ? []
        : [
            [
              "/drives/setup",
              { ...drive("setup", config.setup.path), is_read_only: !config.setup.writable },
            ] as const,
          ]),
      ...(config.setupHome === undefined
        ? []
        : [["/drives/setup_home", drive("setup_home", config.setupHome)] as const]),
      ...(config.claude === undefined
        ? []
        : [["/drives/claude", drive("claude", config.claude)] as const]),
      ...(config.claude === undefined || config.userConfig === undefined
        ? []
        : [["/drives/user_config", drive("user_config", config.userConfig)] as const]),
      ...(config.returnsMemory !== true
        ? []
        : [
            [
              "/balloon",
              {
                amount_mib: 0,
                deflate_on_oom: true,
                stats_polling_interval_s: 0,
                free_page_reporting: true,
              },
            ] as const,
          ]),
      ["/vsock", { guest_cid: config.guestCid, uds_path: config.vsockPath }],
    ];
    for (const [route, payload] of calls) {
      if (!(yield* callApi(apiSocket, "PUT", route, payload))) return false;
    }
    return true;
  },
  Effect.timeout("30 seconds"),
  Effect.orElseSucceed(() => false),
);

/** Starts a configured VM's guest. */
export const startGuest = Effect.fn("VmRuntime.startGuest")(
  (apiSocket: string) => callApi(apiSocket, "PUT", "/actions", { action_type: "InstanceStart" }),
  Effect.timeout("30 seconds"),
  Effect.orElseSucceed(() => false),
);
