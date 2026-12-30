/**
 * Codex drives (`agentDrives.ts`), in `<T3 home>/vm/codex`: OpenAI's own package of the one release
 * this server was tested with, checked against the checksum pinned here. The guest finds it at
 * /opt/claude, where every agent's drive is mounted.
 */
import { makeAgentDrives, type GuestAgentProgram } from "./agentDrives.ts";
import { GUEST_ARCHITECTURE, GUEST_RUST_TARGET } from "./guestArchitecture.ts";

const VERSION = "0.177.4";
const SHA256 = {
  x64: "5723c51c71532ed4b14f842a1378b1662ec893164613f639aa61a6bdb13248e9",
  arm64: "708fa553af00bb0ced3695b4d461517a27274aa95bb0d4431061e71f962c0f94",
} as const;

export const GUEST_CODEX: GuestAgentProgram = {
  version: VERSION,
  pin: {
    url: `https://github.com/openai/codex/releases/download/rust-v${VERSION}/codex-package-${GUEST_RUST_TARGET}.tar.gz`,
    sha256: SHA256[GUEST_ARCHITECTURE],
    mode: 0o600,
  },
};

/** Codex's program in a guest, which finds the package's other files beside it. */
export const GUEST_CODEX_BINARY = "/opt/claude/bin/codex";

export const makeCodexDrives = (options: {
  /** `<T3 home>/vm/codex`. */
  readonly directory: string;
  readonly searchPath: string | undefined;
}) =>
  makeAgentDrives({
    ...options,
    program: "Codex",
    // Half the package, for a microphone no guest has.
    contents: { archiveWithout: ["codex-resources/voice"] },
  });
