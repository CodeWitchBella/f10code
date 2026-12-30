import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type { VmProviderOrigin } from "@t3tools/vm-firecracker/proxy";
import * as Context from "effect/Context";

/**
 * Lets `vm:prove` run Codex, which no server offers yet, against a scripted OpenAI: the driver with
 * a fixed status and a made-up login, and where Codex's proxy route sends requests. Never provide it
 * from a flag, setting or environment variable: a server that has it trusts another address.
 */
export const VmCodexScript = Context.Reference<
  | {
      readonly withScript: <R>(driver: AnyProviderDriver<R>) => AnyProviderDriver<R>;
      readonly origin: VmProviderOrigin;
    }
  | undefined
>("t3/vm/VmCodexScript", { defaultValue: () => undefined });
