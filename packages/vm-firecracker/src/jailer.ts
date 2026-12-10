/**
 * The jailed mode's per-user host setup, which `<server> vm install-jailer` installs with sudo:
 * the pinned jailer and Firecracker, a template unit, a polkit rule for that user's units only,
 * and a bus policy for CleanUnit. The server only reads it.
 */
import type { VmJailerStatus } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { FIRECRACKER_VERSION } from "./guestImage.ts";

/** Bumped whenever the installer writes something a server of this version needs differently. */
export const JAILER_INSTALL_FORMAT = 1;

export const JAILER_DIRECTORY = "/usr/libexec/f10-vm";
export const JAILED_STATE_ROOT = "/var/lib/f10-vm";
/** Where the jailer builds its chroots: a tmpfs only the unit's mount namespace sees. */
const CHROOT_BASE = "/run/f10-vm-jail";

/**
 * The user-owned folders under the jailed root. Everything hard-linked into a thread directory
 * comes from them, so they must stay on the thread directories' file system.
 */
export const JAILED_STORES = ["images", "layers", "agents", "claude"] as const;
export type JailedStore = (typeof JAILED_STORES)[number];

/** Where the setup lives; tests point it at a temporary directory owned by themselves. */
export const VmJailerHost = Context.Reference<{
  readonly libexec: string;
  readonly stateRoot: string;
  readonly systemdDirectory: string;
  readonly polkitDirectory: string;
  readonly busPolicyDirectory: string;
  /** Who must own every root-owned part, so nothing the user's processes write is trusted. */
  readonly owner: number;
}>("@t3tools/vm-firecracker/jailer/VmJailerHost", {
  defaultValue: () => ({
    libexec: JAILER_DIRECTORY,
    stateRoot: JAILED_STATE_ROOT,
    systemdDirectory: "/etc/systemd/system",
    polkitDirectory: "/etc/polkit-1/rules.d",
    busPolicyDirectory: "/etc/dbus-1/system.d",
    owner: 0,
  }),
});

/** What `VERSION` holds, in the binaries' folder and in each user's jailed root. */
export const jailerVersion = () =>
  `firecracker ${FIRECRACKER_VERSION}\nformat ${JAILER_INSTALL_FORMAT}\n`;

export const jailedUnitTemplate = (uid: number) => `f10-vm-${uid}@.service`;

/** `id` is the VM's 16 hex digits, which the jailer also takes as its id. */
export const jailedUnitName = (uid: number, id: string) => `f10-vm-${uid}@${id}.service`;

/** Exactly the units the polkit rule lets `uid` start, stop, clean and kill. */
export const jailedUnitPattern = (uid: number) =>
  new RegExp(`^f10-vm-${uid}@[0-9a-f]{16}\\.service$`, "u");

export const polkitRulesFile = (uid: number) => `50-f10-vm-${uid}.rules`;
export const BUS_POLICY_FILE = "f10-vm.conf";

export const jailedRoot = (stateRoot: string, uid: number) => `${stateRoot}/${uid}`;

export const renderJailedUnit = (input: { readonly uid: number; readonly gid: number }) => {
  const { uid, gid } = input;
  const thread = `${JAILED_STATE_ROOT}/${uid}/threads/%i`;
  // Left behind by every stop, and in the way of the next start: the jailer's device nodes (it
  // fails on an existing one), its pid file (created exclusively), a crash's old_root, and the
  // sockets Firecracker refuses to bind over.
  const leftovers = [
    "dev",
    "firecracker",
    "firecracker.pid",
    "old_root",
    "run/api.sock",
    "run/v.sock",
  ]
    .map((name) => `${thread}/${name}`)
    .join(" \\\n  ");
  return `# Written by \`vm install-jailer\`: one F10 Code VM per instance, for uid ${uid} only.
[Unit]
Description=F10 Code VM %i
# Shutdown stops it only after the user's servers, which hibernate it first.
Before=user@${uid}.service

[Service]
Type=exec
User=${uid}
StateDirectory=f10-vm/${uid}/threads/%i
StateDirectoryMode=0700
TemporaryFileSystem=${CHROOT_BASE}
BindPaths=${thread}:${CHROOT_BASE}/firecracker/%i/root
PrivateNetwork=yes
CollectMode=inactive-or-failed
# \`+\`: the jailer runs as root, inside this unit's mount and network namespaces.
ExecStart=+${JAILER_DIRECTORY}/jailer --id %i --uid ${uid} --gid ${gid} \\
  --exec-file ${JAILER_DIRECTORY}/firecracker --chroot-base-dir ${CHROOT_BASE} \\
  -- --api-sock run/api.sock --log-path firecracker.log
ExecStopPost=/usr/bin/rm -rf --one-file-system \\
  ${leftovers}
`;
};

/** polkit gives rules no uid, only the user's name. */
export const renderPolkitRules = (input: { readonly uid: number; readonly user: string }) => {
  const pattern = jailedUnitPattern(input.uid).source.replaceAll("/", "\\/");
  return `// Written by \`vm install-jailer\`: lets ${input.user} (uid ${input.uid}), and no one else,
// start, stop, clean and kill its own F10 Code VM units. Never set-property: the unit starts
// root code.
polkit.addRule(function (action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units") return polkit.Result.NOT_HANDLED;
  if (subject.user !== ${JSON.stringify(input.user)}) return polkit.Result.NOT_HANDLED;
  var verbs = ["start", "stop", "clean", "reset-failed", "kill"];
  var unit = action.lookup("unit");
  var verb = action.lookup("verb");
  if (typeof unit !== "string" || !/${pattern}/.test(unit)) return polkit.Result.NOT_HANDLED;
  return verbs.indexOf(verb) === -1 ? polkit.Result.NOT_HANDLED : polkit.Result.YES;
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

  const checks: ReadonlyArray<Effect.Effect<string | undefined>> = [
    rootDirectory(host.libexec),
    holds(path.join(host.libexec, "VERSION"), jailerVersion()),
    rootFile(path.join(host.libexec, "jailer")),
    rootFile(path.join(host.libexec, "firecracker")),
    rootFile(unit),
    polkitMissing,
    rootFile(path.join(host.busPolicyDirectory, BUS_POLICY_FILE)),
    rootDirectory(root),
    rootDirectory(path.join(root, "threads")),
    ...JAILED_STORES.map((store) => ownedBy(uid, "Directory")(path.join(root, store))),
    rootFile(marker),
    holds(marker, jailerVersion()),
  ];
  for (const check of checks) {
    const problem = yield* check;
    if (problem !== undefined) return status("outdated", problem);
  }
  return status("jailed");
});
