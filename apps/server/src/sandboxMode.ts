import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Sandbox mode: this server runs inside the Flatpak sandbox, so it starts nothing for a thread
 * outside a VM. A fact about the server, never a setting or a client's choice. Services read it
 * once, when they are built; the server provides it at its root, from `detectSandboxMode`.
 */
export class SandboxMode extends Context.Reference<boolean>("t3/SandboxMode", {
  defaultValue: () => false,
}) {}

/**
 * Every Flatpak server is in it. `T3CODE_SANDBOX_MODE=1` turns it on for a dev server; nothing
 * turns it off inside a Flatpak, and an unreadable value fails closed.
 */
export const detectSandboxMode = Effect.gen(function* () {
  if (yield* HostProcess.InFlatpak) return true;
  return yield* Config.Boolean("T3CODE_SANDBOX_MODE").pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => true),
  );
});
