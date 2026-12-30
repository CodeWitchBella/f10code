import * as HostProcess from "@t3tools/shared/HostProcess";

/** KVM runs only guests of the host's own architecture. */
export const GUEST_ARCHITECTURE =
  HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
export type GuestArchitecture = "arm64" | "x64";
const isArm = GUEST_ARCHITECTURE === "arm64";

/** The guest's names in Claude's releases and in Rust's targets. */
export const GUEST_CLAUDE_PLATFORM = isArm ? "linux-arm64" : "linux-x64";
export const GUEST_RUST_TARGET = isArm ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";

/**
 * Whether SendCtrlAltDel is the keyboard's, which systemd itself reboots on. On arm64 it presses a
 * power button instead, which only systemd-logind acts on, so there the guest agent reboots.
 */
export const HAS_CTRL_ALT_DEL = !isArm;
