import * as Schema from "effect/Schema";

/** One Codex knows, so it offers its usual tools. No model runs. */
export const CODEX_PROOF_MODEL = "gpt-6-luna";
/** Where server.ts finds what `vm:prove:codex` made up for its run. */
export const CODEX_PROOF_ENV = "VM_PROVE_CODEX";
export const CodexProof = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    accountId: Schema.String,
    port: Schema.Int,
    certificate: Schema.String,
  }),
);
