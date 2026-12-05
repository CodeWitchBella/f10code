import { guestClaudeFromManifest } from "@t3tools/vm-firecracker/image";

// The SDK doesn't export its manifest; the bundle inlines it, so packaged servers need no copy.
import manifest from "../../node_modules/@anthropic-ai/claude-agent-sdk/manifest.json" with { type: "json" };

/** The guest's Claude CLI: the version this server's Agent SDK was built against. */
export const GUEST_CLAUDE = guestClaudeFromManifest(manifest);
