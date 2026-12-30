import * as Context from "effect/Context";

/**
 * Sandbox mode: this server runs inside the Flatpak sandbox, so it starts nothing for a thread
 * outside a VM and has none of the host's CLIs. A fact about the server, never a setting or a
 * client's choice. Services read it once, when they are built; the server provides it at its root.
 */
export class SandboxMode extends Context.Reference<boolean>("t3/SandboxMode", {
  defaultValue: () => false,
}) {}
