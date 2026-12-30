import { guestClaudeFromManifest } from "@t3tools/vm-firecracker/claude";

// The SDK exports neither file; the bundle inlines both, so packaged servers need no copy.
import manifest from "../../node_modules/@anthropic-ai/claude-agent-sdk/manifest.json" with { type: "json" };
import sdkPackage from "../../node_modules/@anthropic-ai/claude-agent-sdk/package.json" with { type: "json" };

/** The Claude CLI this server's Agent SDK was built against: what a VM runs without a better one. */
export const SDK_CLAUDE = guestClaudeFromManifest(manifest);

/** This server's Agent SDK version, which Claude releases list when they were tested with it. */
export const AGENT_SDK_VERSION = sdkPackage.version;
