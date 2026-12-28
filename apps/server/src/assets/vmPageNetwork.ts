import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { isHtmlRenderAttachmentId } from "../attachmentStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VmAccess from "../vm/VmAccess.ts";

/** The hosts that a VM thread may reach now; none if they can't be read. */
const allowlistOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  return (yield* (yield* VmAccess.VmAccess).forThread(threadId))?.access.allowlist ?? [];
});

/**
 * The hosts that a VM thread's `html_render` page may reach in its reader's browser: the thread's
 * allowlist as it is now. Undefined for every other attachment, and empty if it can't be read.
 */
export const vmPageAllowlist = Effect.fn("AssetAccess.vmPageAllowlist")(
  function* (attachmentId: string) {
    if (!isHtmlRenderAttachmentId(attachmentId)) return undefined;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.findAttachmentThread(attachmentId);
    if (thread?.isolation !== "vm") return undefined;
    return yield* allowlistOf(thread.id);
  },
  Effect.tapError((cause) =>
    Effect.logWarning("Could not read a page's network allowlist; it stays offline.", { cause }),
  ),
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
);

/**
 * The hosts that a VM thread's MCP app may reach, of those it declared. Undefined for a host
 * thread's app, and empty for one whose thread can't be told or read.
 */
export const vmAppAllowlist = Effect.fn("AssetAccess.vmAppAllowlist")(
  function* (attachmentId: string) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.findAttachmentThread(attachmentId);
    if (thread === null) return [];
    return thread.isolation === "vm" ? yield* allowlistOf(thread.id) : undefined;
  },
  Effect.tapError((cause) =>
    Effect.logWarning("Could not read an MCP app's network allowlist; it stays offline.", {
      cause,
    }),
  ),
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
);
