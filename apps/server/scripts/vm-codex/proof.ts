import * as Schema from "effect/Schema";

/** One Codex knows, so it offers its usual tools. No model runs. */
export const CODEX_PROOF_MODEL = "gpt-6-luna";
/** What runs in a guest instead of its Codex once the guest has put it there. */
export const CODEX_IMPOSTOR = "/home/agent/vm-prove-codex.mjs";
/** Where server.ts finds what `vm:prove:codex` made up for its run. */
export const CODEX_PROOF_ENV = "VM_PROVE_CODEX";
export const CodexProof = Schema.fromJsonString(
  Schema.Struct({
    port: Schema.Int,
    certificate: Schema.String,
  }),
);
