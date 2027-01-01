import * as Context from "effect/Context";

/**
 * Lets ACP agents run in VM threads, for `vm:prove:acp`. They stay off for users until one is
 * supported. Never provide it from a flag, setting or environment variable.
 */
export const VmAcpAgents = Context.Reference<boolean>("t3/vm/VmAcpAgents", {
  defaultValue: () => false,
});

/** Lets a local command run as an agent, in its thread's VM unless it has a recipe. Only for `vm:prove:acp`. */
export const VmAcpCommands = Context.Reference<boolean>("t3/vm/VmAcpCommands", {
  defaultValue: () => false,
});
