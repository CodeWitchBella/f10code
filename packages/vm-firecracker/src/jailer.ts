/**
 * The jailed mode's per-user host setup, which the script `<server> vm install-jailer` prints
 * installs as root: the pinned jailer and Firecracker, a block of uids reserved for that user's VMs,
 * a template unit, a polkit rule for that user's units only, a bus policy for CleanUnit, and under
 * SELinux a policy module for the polkit rule. The server only reads it.
 */
import type { VmJailerStatus } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { FIRECRACKER_VERSION, PINNED_FILES } from "./guestImage.ts";
import { RECORD_FILE } from "./processRecords.ts";

/**
 * Bumped whenever the installer writes something a server of this version needs differently. New
 * binary pins need no bump: `VERSION` records their sha256s.
 */
export const JAILER_INSTALL_FORMAT = 9;

export const JAILER_DIRECTORY = "/usr/libexec/f10-vm";
export const JAILED_STATE_ROOT = "/var/lib/f10-vm";
export const SYSTEMD_SYSTEM_DIRECTORY = "/etc/systemd/system";
export const POLKIT_RULES_DIRECTORY = "/etc/polkit-1/rules.d";
export const BUS_POLICY_DIRECTORY = "/etc/dbus-1/system.d";
/** Where the jailer builds its chroots: a tmpfs only the unit's mount namespace sees. */
const CHROOT_BASE = "/run/f10-vm-jail";

/**
 * The user-owned folders under the jailed root. Everything hard-linked into a thread directory
 * comes from them, so they must stay on the thread directories' file system.
 */
export const JAILED_STORES = ["images", "layers", "agents", "claude"] as const;
export type JailedStore = (typeof JAILED_STORES)[number];

/** The user's folder for the slot map (`vmSlots.ts`): the jailed root itself is root's. */
export const JAILED_SLOT_MAP = "slot-map";

/** Every folder of the user's under the jailed root. */
export const JAILED_USER_FOLDERS = [...JAILED_STORES, JAILED_SLOT_MAP] as const;

/** Where the setup lives; tests point it at a temporary directory owned by themselves. */
export const VmJailerHost = Context.Reference<{
  readonly libexec: string;
  readonly stateRoot: string;
  readonly systemdDirectory: string;
  readonly polkitDirectory: string;
  readonly busPolicyDirectory: string;
  /** selinuxfs, which holds `enforce` only while SELinux is enabled. */
  readonly selinuxfs: string;
  /** Who must own every root-owned part, so nothing the user's processes write is trusted. */
  readonly owner: number;
}>("@t3tools/vm-firecracker/jailer/VmJailerHost", {
  defaultValue: () => ({
    libexec: JAILER_DIRECTORY,
    stateRoot: JAILED_STATE_ROOT,
    systemdDirectory: SYSTEMD_SYSTEM_DIRECTORY,
    polkitDirectory: POLKIT_RULES_DIRECTORY,
    busPolicyDirectory: BUS_POLICY_DIRECTORY,
    selinuxfs: "/sys/fs/selinux",
    owner: 0,
  }),
});

/** What `VERSION` holds, in the binaries' folder and in each user's jailed root. */
export const jailerVersion = () =>
  `firecracker ${FIRECRACKER_VERSION}\nformat ${JAILER_INSTALL_FORMAT}\n` +
  `firecracker sha256 ${PINNED_FILES.firecracker.sha256}\n` +
  `jailer sha256 ${PINNED_FILES.jailer.sha256}\n`;

export const jailedUnitTemplate = (uid: number) => `f10-vm-${uid}@.service`;

/**
 * Each user's VMs run under ids of their own block, `prefix * VM_UID_BLOCK + slot`: the install
 * reserves the prefix, and each thread keeps a slot for its lifetime. The prefixes cover systemd's
 * unused id band, 1879048192–2147352575, in whole blocks.
 */
export const VM_UID_BLOCK = 100_000;
export const FIRST_UID_PREFIX = 18_791;
export const LAST_UID_PREFIX = 21_472;

/** A slot's instance name: always 5 digits, `00000`–`99999`, as the polkit rule demands. */
export const formatSlot = (slot: number) => String(slot).padStart(5, "0");

export const vmUidOf = (prefix: number, slot: number) => prefix * VM_UID_BLOCK + slot;

export const jailedUnitName = (uid: number, slot: number) =>
  `f10-vm-${uid}@${formatSlot(slot)}.service`;

/** Exactly the units the polkit rule lets `uid` start, stop and clean. */
export const jailedUnitPattern = (uid: number) =>
  new RegExp(`^f10-vm-${uid}@[0-9]{5}\\.service$`, "u");

export const polkitRulesFile = (uid: number) => `50-f10-vm-${uid}.rules`;
export const BUS_POLICY_FILE = "f10-vm.conf";

/** `semodule -i` names the module after its file. */
export const SELINUX_MODULE = "f10-vm";
export const SELINUX_MODULE_FILE = `${SELINUX_MODULE}.cil`;

export const jailedRoot = (stateRoot: string, uid: number) => `${stateRoot}/${uid}`;

/** Where each slot's directory is, named by its instance. */
export const jailedSlots = (stateRoot: string, uid: number) =>
  `${jailedRoot(stateRoot, uid)}/slots`;

/** The prefix registry: root's, one `<user uid> <prefix>` line per installed user. */
export const uidRangesFile = (stateRoot: string) => `${stateRoot}/uid-ranges`;
export const JAILED_UID_RANGES = uidRangesFile(JAILED_STATE_ROOT);

/**
 * Firecracker's working directory holds `work`, the thread directory: jailed, the jail root is
 * root's and `work` is bound into it; unjailed, `work` links to the directory itself. Every path
 * Firecracker is given starts with it, so both modes share one launch path and snapshot format.
 */
export const VM_WORK = "work";
export const firecrackerArguments = [
  "--api-sock",
  `${VM_WORK}/run/api.sock`,
  "--log-path",
  `${VM_WORK}/firecracker.log`,
] as const;

export type UnitSandbox = Readonly<Record<string, boolean | string | ReadonlyArray<string>>>;

/**
 * The systemd sandboxing both modes' VM units get, as D-Bus properties for the unjailed unit too, so
 * only booleans, strings and string lists. Never `PrivateDevices=` or `ProtectClock=` here: each
 * sets a device policy, which blocks `/dev/kvm` unless the unit allows it, as the jailed one does.
 */
export const VM_UNIT_SANDBOX = {
  NoNewPrivileges: true,
  PrivateNetwork: true,
  PrivateIPC: true,
  ProtectSystem: "strict",
  ProtectKernelTunables: true,
  ProtectKernelModules: true,
  ProtectControlGroups: true,
  ProtectHostname: true,
  LockPersonality: true,
  MemoryDenyWriteExecute: true,
  RestrictRealtime: true,
  RestrictSUIDSGID: true,
  RestrictAddressFamilies: ["AF_UNIX"],
  SystemCallArchitectures: ["native"],
} as const satisfies UnitSandbox;

const sandboxLines = (sandbox: UnitSandbox) =>
  Object.entries(sandbox)
    .map(([name, value]) => {
      const text =
        typeof value === "boolean"
          ? value
            ? "yes"
            : "no"
          : typeof value === "string"
            ? value
            : value.join(" ");
      return `${name}=${text}\n`;
    })
    .join("");

/** What the install script's template holds until it knows the prefix it reserved. */
export const UID_PREFIX_PLACEHOLDER = "@F10_UID_PREFIX@";

export const renderJailedUnit = (input: {
  readonly uid: number;
  readonly prefix: number | typeof UID_PREFIX_PLACEHOLDER;
}) => {
  const { uid, prefix } = input;
  const jail = `${CHROOT_BASE}/firecracker/%i/root`;
  return `# Written by \`vm install-jailer\`: one F10 Code VM per instance, for uid ${uid} only.
[Unit]
Description=F10 Code VM %i
# Shutdown stops it only after the user's servers, which hibernate it first.
Before=user@${uid}.service
CollectMode=inactive-or-failed

[Service]
Type=exec
User=${uid}
StateDirectory=f10-vm/${uid}/slots/%i
# systemd chmods it on every start; 0710 keeps the ACL mask at --x, so the slot's uid can enter.
StateDirectoryMode=0710
# The jail root, its /dev and Firecracker's copy are on this tmpfs, which only the unit sees: the
# jailer acts as root, and never in a folder the user can write. \`dev\`: the jailer's /dev/kvm
# must open from it.
TemporaryFileSystem=${CHROOT_BASE}:dev
BindPaths=${JAILED_STATE_ROOT}/${uid}/slots/%i:${jail}/${VM_WORK}
# An empty /proc/misc: the jailer then makes no /dev/userfaultfd, which Firecracker doesn't use.
BindReadOnlyPaths=/dev/null:/proc/misc
${sandboxLines(VM_UNIT_SANDBOX)}ProtectHome=yes
# The jailer's root steps only: unshare, mount and pivot_root, mknod, chown, writing into the jail
# it has given the slot's uid, and dropping to that uid. Firecracker keeps none of them.
CapabilityBoundingSet=CAP_SYS_ADMIN CAP_MKNOD CAP_CHOWN CAP_DAC_OVERRIDE CAP_SETUID CAP_SETGID
# The jailer makes kvm and tun nodes (mknod is checked too), and Firecracker opens only kvm. tun
# is allowed by its class, misc, and for mknod only: a path entry is dropped when its node is
# missing on the host. The empty /proc/misc above keeps the jailer from making any other node.
DevicePolicy=closed
DeviceAllow=/dev/kvm rwm
DeviceAllow=char-misc m
ProtectClock=yes
ProtectKernelLogs=yes
# Firecracker's sockets keep their group bits, the ACL mask, so the user's entry they inherit from
# run/'s default ACL takes effect.
UMask=0007
# Firecracker filters its own threads only once the VM is built: booting and restoring a snapshot
# run under this filter alone. mincore: Firecracker's filter allows it.
SystemCallFilter=@system-service mount umount2 pivot_root mincore
SystemCallErrorNumber=EPERM
# The jailer unshares a mount namespace of its own.
RestrictNamespaces=mnt
# Runs as the user once systemd made the slot directory. Without the VM record a boot writes first,
# the unit skips, not failing: the start that only makes the directory runs no jailer or Firecracker.
ExecCondition=/usr/bin/test -f ${JAILED_STATE_ROOT}/${uid}/slots/%i/${RECORD_FILE}
# \`!\`: the jailer runs as root, but under the sandboxing above, which \`+\` would skip. Firecracker
# runs as the slot's own uid and gid: the polkit rule admits only 5-digit instances, so the joined
# number is always in uid ${uid}'s block.
ExecStart=!${JAILER_DIRECTORY}/jailer --id %i --uid ${prefix}%i --gid ${prefix}%i \\
  --exec-file ${JAILER_DIRECTORY}/firecracker --chroot-base-dir ${CHROOT_BASE} \\
  -- ${firecrackerArguments.join(" ")}
`;
};

/** polkit gives rules no uid, only the user's name. */
export const renderPolkitRules = (input: { readonly uid: number; readonly user: string }) => {
  const pattern = jailedUnitPattern(input.uid).source.replaceAll("/", "\\/");
  const template = `${SYSTEMD_SYSTEM_DIRECTORY}/${jailedUnitTemplate(input.uid)}`;
  return `// Written by \`vm install-jailer\`: lets ${input.user} (uid ${input.uid}), and no one else,
// start, stop and clean its own F10 Code VM units. Never set-property or kill: the unit starts
// root code.
polkit.addRule(function (action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units") return polkit.Result.NOT_HANDLED;
  if (subject.user !== ${JSON.stringify(input.user)}) return polkit.Result.NOT_HANDLED;
  var verbs = ["start", "stop", "clean", "reset-failed"];
  var unit = action.lookup("unit");
  if (typeof unit !== "string" || !/${pattern}/.test(unit)) return polkit.Result.NOT_HANDLED;
  if (verbs.indexOf(action.lookup("verb")) === -1) return polkit.Result.NOT_HANDLED;
  // systemd asks the same for StartTransientUnit, which it refuses only while the template exists:
  // without it, "start" would run a unit of the user's own making as root.
  try {
    polkit.spawn(["/usr/bin/test", "-f", ${JSON.stringify(template)}]);
  } catch (error) {
    return polkit.Result.NOT_HANDLED;
  }
  return polkit.Result.YES;
});
`;
};

export const renderBusPolicy = () => `<?xml version="1.0"?>
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"
  "https://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<!-- Written by \`vm install-jailer\`. systemd's own policy leaves CleanUnit out, so the bus
     refuses it before polkit is asked; F10 Code's polkit rules still decide each call. -->
<busconfig>
  <policy context="default">
    <allow send_destination="org.freedesktop.systemd1"
           send_interface="org.freedesktop.systemd1.Manager"
           send_member="CleanUnit"/>
  </policy>
</busconfig>
`;

const SELINUX_STATE_TYPE = "f10_vm_var_lib_t";

/**
 * Fedora's policy lets polkitd search unit file folders but not stat their files, which the polkit
 * rule's template check needs. It lets systemd empty a `var_lib_t` folder but not remove it, so the
 * state root gets an ordinary file type of its own, which `CleanUnit` may remove.
 */
export const renderSelinuxModule = () =>
  `; Written by \`vm install-jailer\`: lets polkitd's \`test -f\` see F10 Code's unit templates,
; and systemd create and remove jailed VMs' slot directories, labelled ${SELINUX_STATE_TYPE}.
(allow policykit_t systemd_unit_file_t (file (getattr)))
(type ${SELINUX_STATE_TYPE})
(roletype object_r ${SELINUX_STATE_TYPE})
(typeattributeset file_type (${SELINUX_STATE_TYPE}))
(typeattributeset non_security_file_type (${SELINUX_STATE_TYPE}))
(typeattributeset non_auth_file_type (${SELINUX_STATE_TYPE}))
(filecon "${JAILED_STATE_ROOT}(/.*)?" any (system_u object_r ${SELINUX_STATE_TYPE} ((s0) (s0))))
(allow init_t ${SELINUX_STATE_TYPE} (dir (create add_name remove_name write setattr rmdir)))
(allow init_t ${SELINUX_STATE_TYPE} (file (setattr unlink)))
(allow init_t ${SELINUX_STATE_TYPE} (lnk_file (setattr unlink)))
(allow init_t ${SELINUX_STATE_TYPE} (sock_file (setattr unlink)))
`;

/** Whether SELinux is enabled; selinuxfs isn't mounted, nor `enforce` there, while it is off. */
export const selinuxEnabled = Effect.fn("VmJailer.selinuxEnabled")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* VmJailerHost;
  return yield* fs.exists(`${host.selinuxfs}/enforce`).pipe(Effect.orElseSucceed(() => false));
});

/** `uid`'s prefix from the registry, when it holds a valid one. */
export const readUidPrefix = Effect.fn("VmJailer.readUidPrefix")(function* (uid: number) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* VmJailerHost;
  const registry = yield* fs
    .readFileString(uidRangesFile(host.stateRoot))
    .pipe(Effect.orElseSucceed(() => ""));
  // The first line for `uid` counts, as in the install script's awk.
  for (const line of registry.split("\n")) {
    const [user, prefix = ""] = line.trim().split(/\s+/u);
    if (user !== String(uid)) continue;
    const value = /^[0-9]{5}$/u.test(prefix) ? Number(prefix) : Number.NaN;
    return value >= FIRST_UID_PREFIX && value <= LAST_UID_PREFIX
      ? Option.some(value)
      : Option.none();
  }
  return Option.none<number>();
});

type Status = Pick<VmJailerStatus, "status" | "detail">;
const status = (value: Status["status"], detail?: string): Status =>
  detail === undefined ? { status: value } : { status: value, detail };

/**
 * Whether `uid`'s VMs can run jailed: `outdated` names the first part missing, of another
 * version, or not owned as installed. Users can't always read polkit's folder; the root-owned
 * `VERSION` the installer writes last vouches for what can't be seen.
 */
export const detectJailer = Effect.fn("VmJailer.detect")(function* (uid: number | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* VmJailerHost;
  // The jailer drops to the user's uid; a server running as root has no setup to use.
  if (uid === undefined || uid === 0) return status("not-installed");
  const root = jailedRoot(host.stateRoot, uid);
  const unit = path.join(host.systemdDirectory, jailedUnitTemplate(uid));
  const marker = path.join(root, "VERSION");
  const info = (file: string) => fs.lstat(file).pipe(Effect.option);
  const unitInfo = yield* info(unit);
  const markerInfo = yield* info(marker);
  if (Option.isNone(unitInfo) && Option.isNone(markerInfo)) {
    return status("not-installed");
  }

  const ownedBy = (owner: number, type: FileSystem.File.Type) => (file: string) =>
    info(file).pipe(
      Effect.map((found) =>
        Option.match(found, {
          onNone: () => `${file} is missing.`,
          onSome: (stat) =>
            stat.type !== type
              ? `${file} is not a ${type === "File" ? "file" : "directory"}.`
              : Option.getOrUndefined(stat.uid) !== owner || (stat.mode & 0o022) !== 0
                ? `${file} is not owned by uid ${owner} or is writable by others.`
                : undefined,
        }),
      ),
    );
  const rootFile = ownedBy(host.owner, "File");
  const rootDirectory = ownedBy(host.owner, "Directory");
  const holds = (file: string, content: string) =>
    fs.readFileString(file).pipe(
      Effect.map((read) => (read === content ? undefined : `${file} is from another version.`)),
      Effect.orElseSucceed(() => `${file} is unreadable.`),
    );
  const polkit = path.join(host.polkitDirectory, polkitRulesFile(uid));
  const polkitMissing = fs.stat(polkit).pipe(
    Effect.as(undefined),
    Effect.catch((error) =>
      Effect.succeed(error.reason._tag === "NotFound" ? `${polkit} is missing.` : undefined),
    ),
  );

  // Only root can list SELinux modules; the file the installer loads it from stands in for it.
  const selinuxModule = path.join(host.libexec, SELINUX_MODULE_FILE);
  const selinuxChecks = (yield* selinuxEnabled())
    ? [
        rootFile(selinuxModule).pipe(
          Effect.map((problem) =>
            problem === undefined ? undefined : `SELinux is on, and ${problem}`,
          ),
        ),
        holds(selinuxModule, renderSelinuxModule()),
      ]
    : [];

  const registry = uidRangesFile(host.stateRoot);
  // The template's uids are its prefix joined to a slot: it must be the one reserved for `uid`.
  const template = Option.match(yield* readUidPrefix(uid), {
    onNone: () => Effect.succeed(`${registry} reserves no uids for uid ${uid}.`),
    onSome: (prefix) => holds(unit, renderJailedUnit({ uid, prefix })),
  });

  const checks: ReadonlyArray<Effect.Effect<string | undefined>> = [
    rootDirectory(host.libexec),
    holds(path.join(host.libexec, "VERSION"), jailerVersion()),
    rootFile(path.join(host.libexec, "jailer")),
    rootFile(path.join(host.libexec, "firecracker")),
    ...selinuxChecks,
    rootFile(unit),
    rootFile(registry),
    template,
    polkitMissing,
    rootFile(path.join(host.busPolicyDirectory, BUS_POLICY_FILE)),
    rootDirectory(root),
    rootDirectory(path.join(root, "threads")),
    rootDirectory(jailedSlots(host.stateRoot, uid)),
    ...JAILED_USER_FOLDERS.map((folder) => ownedBy(uid, "Directory")(path.join(root, folder))),
    rootFile(marker),
    holds(marker, jailerVersion()),
  ];
  for (const check of checks) {
    const problem = yield* check;
    if (problem !== undefined) return status("outdated", problem);
  }
  return status("jailed");
});
