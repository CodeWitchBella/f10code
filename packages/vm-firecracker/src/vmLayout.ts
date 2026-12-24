/**
 * What every VM's thread directory and unit share, whatever its isolation level.
 */

/**
 * Firecracker's working directory holds `work`, the thread directory: in the isolated launcher's
 * jail it is bound there, and contained it is a `work -> .` link the launcher makes. Every path
 * Firecracker is given starts with it, so both levels share one launch path and snapshot format.
 */
export const VM_WORK = "work";

/** Slot directories are named with 5 digits, `00000`–`99999`. */
export const SLOT_LIMIT = 100_000;

export const formatSlot = (slot: number) => String(slot).padStart(5, "0");

export type UnitSandbox = Readonly<Record<string, boolean | string | ReadonlyArray<string>>>;

export const VM_UNIT_DESCRIPTION = "F10 Code VM";

/**
 * A VM unit's ExecStart. The user manager hands units its whole environment (SSH_AUTH_SOCK,
 * DBUS_SESSION_BUS_ADDRESS and more), and UnsetEnvironment= only takes names.
 */
export const vmExecStart = (argv: ReadonlyArray<string>) => ({
  path: "/usr/bin/env",
  argv: ["env", "-i", ...argv],
});

/**
 * An isolated VM's unit: `VM_UNIT_SANDBOX` would break its newuidmap. UMask keeps its sockets'
 * group bits, the ACL mask, so run/'s inherited user entry applies. The host VM broker
 * (`nix/f10-vm-launch/src/broker.rs`) sets the same, held to it by `broker-golden.json`.
 */
export const ISOLATED_UNIT_SANDBOX = {
  UMask: "0007",
  KeyringMode: "private",
} as const satisfies UnitSandbox;

/**
 * The systemd sandboxing a contained VM's unit gets, as D-Bus properties, so only booleans,
 * strings and string lists. Never `PrivateDevices=` or `ProtectClock=` here: each sets a device
 * policy, which blocks `/dev/kvm` in a user unit.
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
