// oxlint-disable effecttsgo/node-builtin-import -- a hash of a constant, made once as the module loads.
/**
 * OpenCode drives (`agentDrives.ts`): OpenCode's own release that T3 Code was tested with, checked
 * against the checksum pinned here, with the config that T3 Code runs it with.
 */
import * as NodeCrypto from "node:crypto";

import type { PinnedFile } from "@t3tools/host-files/pinned";
import * as Effect from "effect/Effect";

import { makeAgentDrives, type GuestAgentProgram } from "./agentDrives.ts";
import { GUEST_ARCHITECTURE } from "./guestArchitecture.ts";

export const OPENCODE_VERSION = "2.7.0";
const SHA256 = {
  x64: "da3079ad0a80fa2c4c751ac5a14e1d6f7877f2529cbc417a039fe563e7171c60",
  arm64: "15ed34ebf68256a86b808ccbd99d32e9ab654186487c06d8199acb662edb498a",
} as const;

export const OPENCODE_ARCHIVE: PinnedFile = {
  url: `https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${GUEST_ARCHITECTURE}.tar.gz`,
  sha256: SHA256[GUEST_ARCHITECTURE],
  mode: 0o600,
};

export const makeOpenCodeDrives = (options: {
  /** `<T3 home>/vm/opencode`. */
  readonly directory: string;
  readonly searchPath: string | undefined;
  /** The text of `opencode.json`. */
  readonly config: string;
}) => {
  const { config, ...rest } = options;
  const configHash = NodeCrypto.createHash("sha256").update(config).digest("hex").slice(0, 12);
  const agent: GuestAgentProgram = {
    version: `${OPENCODE_VERSION}-${configHash}`,
    pin: OPENCODE_ARCHIVE,
  };
  return makeAgentDrives({
    ...rest,
    program: "OpenCode",
    contents: { archiveWithout: [] },
    files: { "opencode.json": config },
  }).pipe(
    Effect.map((drives) => ({
      version: agent.version,
      isMade: drives.isMade(agent.version),
      ensure: drives.ensure(agent),
      /** Removes those of earlier servers' pins. */
      sweep: drives.sweep(new Set([agent.version])),
    })),
  );
};
