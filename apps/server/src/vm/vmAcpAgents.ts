import * as Context from "effect/Context";

/** Lets a local command run as an agent, in its thread's VM unless it has a recipe. Only for `vm:prove:acp`. */
export const VmAcpCommands = Context.Reference<boolean>("t3/vm/VmAcpCommands", {
  defaultValue: () => false,
});
