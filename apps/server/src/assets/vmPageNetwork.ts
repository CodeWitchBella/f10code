import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";

import { isHtmlRenderAttachmentId } from "../attachmentStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";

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
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    return resolveProjectSettings(settings, thread.projectId).settings.vmNetworkAllowlist;
  },
  Effect.tapError((cause) =>
    Effect.logWarning("Could not read a page's network allowlist; it stays offline.", { cause }),
  ),
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
);
