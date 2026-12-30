/**
 * Claude drives (`agentDrives.ts`), one per Claude CLI version in `<T3 home>/vm/claude`, holding the
 * guest's `claude`.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { AgentDriveError, makeAgentDrives } from "./agentDrives.ts";
import { verifyClaudeManifest } from "./claudeSignature.ts";
import { GUEST_CLAUDE_PLATFORM } from "./guestArchitecture.ts";

export { GUEST_CLAUDE_PLATFORM };
export const CLAUDE_RELEASES = "https://downloads.claude.ai/claude-code-releases";
/** What a version must look like: it becomes part of a URL and a file name. */
export const CLAUDE_VERSION = /^\d+\.\d+\.\d+$/u;
/**
 * Anthropic signs release manifests from 2.1.89 on; earlier ones have none
 * (https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing).
 */
const FIRST_SIGNED_RELEASE = [2, 1, 89] as const;
const PROGRAM = "Claude Code";

/** A Claude CLI build for the guest: its version and its platform's binary's sha256. */
export interface GuestClaude {
  readonly version: string;
  readonly sha256: string;
}

const ClaudeManifest = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Struct({
    "linux-x64": Schema.Struct({ checksum: Schema.String }),
    "linux-arm64": Schema.Struct({ checksum: Schema.String }),
  }),
  sdkCompat: Schema.optional(
    Schema.Struct({ testedWrapperVersions: Schema.optional(Schema.Array(Schema.String)) }),
  ),
});
export const decodeClaudeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeManifest),
);

/** The guest's Claude from a release's `manifest.json` (the Agent SDK ships its pin's). */
export const guestClaudeFromManifest = (manifest: typeof ClaudeManifest.Type): GuestClaude => ({
  version: manifest.version,
  sha256: manifest.platforms[GUEST_CLAUDE_PLATFORM].checksum,
});

const isSignedRelease = (version: string) => {
  const parts = version.split(".").map(Number);
  for (const [index, first] of FIRST_SIGNED_RELEASE.entries()) {
    const part = parts[index] ?? 0;
    if (part !== first) return part > first;
  }
  return true;
};

/**
 * Whether a `manifest.json.sig` is Anthropic's signature over exactly these manifest bytes; tests
 * swap in their own signer.
 */
export const ClaudeReleaseVerifier = Context.Reference<
  (manifest: Uint8Array, signature: string) => boolean
>("t3/vm/ClaudeReleaseVerifier", { defaultValue: () => verifyClaudeManifest });

/**
 * `version`'s build for the guest, or undefined when its release doesn't list `sdkVersion` among the
 * Agent SDK versions it was tested with or predates signed releases. Fails at `signature` when
 * the release's manifest isn't signed by Anthropic, before anything in it is read.
 */
export const claudeRelease = Effect.fn("claudeDrives.release")(function* (
  version: string,
  sdkVersion: string,
) {
  if (!CLAUDE_VERSION.test(version)) return undefined;
  if (!isSignedRelease(version)) return undefined;
  const client = yield* HttpClient.HttpClient;
  const verify = yield* ClaudeReleaseVerifier;
  const fail = (step: AgentDriveError["step"]) => (cause: unknown) =>
    new AgentDriveError({ program: PROGRAM, version, step, cause });
  const fetch = (file: string) =>
    client.get(`${CLAUDE_RELEASES}/${version}/${file}`).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.arrayBuffer, (body) => ({
          status: response.status,
          body: new Uint8Array(body),
        })),
      ),
      Effect.timeout("10 seconds"),
      Effect.mapError(fail("release")),
    );
  const manifestFile = yield* fetch("manifest.json");
  if (manifestFile.status !== 200) {
    return yield* fail("release")(`manifest.json answered ${manifestFile.status}`);
  }
  const signature = yield* fetch("manifest.json.sig");
  if (signature.status !== 200) {
    // Only a missing signature is the release's fault; other answers may pass.
    const missing = signature.status === 403 || signature.status === 404;
    return yield* fail(missing ? "signature" : "release")(
      `manifest.json.sig answered ${signature.status}`,
    );
  }
  if (!verify(manifestFile.body, new TextDecoder().decode(signature.body))) {
    return yield* fail("signature")("manifest.json.sig doesn't verify");
  }
  const manifest = yield* decodeClaudeManifest(new TextDecoder().decode(manifestFile.body)).pipe(
    Effect.mapError(fail("release")),
  );
  const tested = manifest.sdkCompat?.testedWrapperVersions ?? [];
  return manifest.version === version && tested.includes(sdkVersion)
    ? guestClaudeFromManifest(manifest)
    : undefined;
});

export const makeClaudeDrives = Effect.fnUntraced(function* (options: {
  /** `<T3 home>/vm/claude`. */
  readonly directory: string;
  readonly searchPath: string | undefined;
}) {
  const drives = yield* makeAgentDrives({
    ...options,
    program: PROGRAM,
    contents: { file: "claude" },
  });
  return {
    ...drives,
    ensure: ({ version, sha256 }: GuestClaude) =>
      drives.ensure({
        version,
        pin: {
          url: `${CLAUDE_RELEASES}/${version}/${GUEST_CLAUDE_PLATFORM}/claude`,
          sha256,
          mode: 0o755,
        },
      }),
  };
});
