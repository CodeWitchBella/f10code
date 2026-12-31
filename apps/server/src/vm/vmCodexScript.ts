import type { VmProviderOrigin } from "@t3tools/vm-firecracker/proxy";
import * as Context from "effect/Context";

/**
 * Where Codex's proxy route sends its requests instead of OpenAI, for `vm:prove:codex`. Never provide
 * it from a flag, setting or environment variable: a server that has it trusts another address.
 */
export const VmCodexScript = Context.Reference<{ readonly origin: VmProviderOrigin } | undefined>(
  "t3/vm/VmCodexScript",
  { defaultValue: () => undefined },
);
