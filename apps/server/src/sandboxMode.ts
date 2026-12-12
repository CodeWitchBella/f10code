import * as HostProcess from "@t3tools/shared/HostProcess";
import { SandboxMode } from "@t3tools/shared/SandboxMode";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export { SandboxMode };

/**
 * Every Flatpak server is in `SandboxMode`. `T3CODE_SANDBOX_MODE=1` turns it on for a dev server;
 * nothing turns it off inside a Flatpak, and an unreadable value fails closed.
 */
export const detectSandboxMode = Effect.gen(function* () {
  if (yield* HostProcess.InFlatpak) return true;
  return yield* Config.Boolean("T3CODE_SANDBOX_MODE").pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => true),
  );
});
