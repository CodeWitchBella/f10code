import type { AssetResource } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmReachableHosts } from "@t3tools/contracts/vm";
import { readStoredMcpAppCsp } from "@t3tools/shared/mcpApp";
import { mcpAppHosts, vmPageBlockedHosts, vmPageHosts } from "@t3tools/shared/pageNetwork";
import { MAX_ASKED_PAGE_HOSTS } from "@t3tools/vm-firecracker/proxy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { isHtmlRenderAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VmAccess from "../vm/VmAccess.ts";

const NO_HOSTS: VmReachableHosts = { allowlist: [], downloadHosts: [] };

/** The hosts that a VM thread may reach now; none if they can't be read. */
const hostsOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  return (yield* (yield* VmAccess.VmAccess).forThread(threadId))?.access ?? NO_HOSTS;
});

/**
 * The hosts that a VM thread's `html_render` page may reach in its reader's browser: those the
 * thread's pages may as it is now. Undefined for every other attachment, and empty if it can't be read.
 */
export const vmPageAllowlist = Effect.fn("AssetAccess.vmPageAllowlist")(
  function* (attachmentId: string) {
    if (!isHtmlRenderAttachmentId(attachmentId)) return undefined;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.findAttachmentThread(attachmentId);
    if (thread?.isolation !== "vm") return undefined;
    return vmPageHosts(yield* hostsOf(thread.id));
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
    return thread.isolation === "vm" ? vmPageHosts(yield* hostsOf(thread.id)) : undefined;
  },
  Effect.tapError((cause) =>
    Effect.logWarning("Could not read an MCP app's network allowlist; it stays offline.", {
      cause,
    }),
  ),
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
);

// Where a page can't write: the server puts one after all that a VM thread's page says, always.
const ASKED_HOSTS = /<!--f10-asked-hosts:([a-z0-9._,-]*)-->$/u;
const ASKED_HOSTS_BYTES = 8 * 1024;

/** The end of a stored VM page: the hosts it asked its drawing's proxy for. */
export const askedHostsEnd = (hosts: Iterable<string>) => `<!--f10-asked-hosts:${[...hosts]}-->`;

// An app's policy is at its start, after the doctype.
const STORED_CSP_BYTES = 256 * 1024;

const readText = Effect.fnUntraced(function* (
  filePath: string,
  range: { readonly offset?: number; readonly bytesToRead: number },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stream(filePath, range).pipe(Stream.decodeText(), Stream.mkString);
});

/**
 * The hosts that a VM thread's page or MCP app wants and is refused only because they are download
 * only now: those the page asked for when it was drawn, or that the app's server declared.
 */
export const vmAssetBlockedHosts = Effect.fn("AssetAccess.vmAssetBlockedHosts")(
  function* (resource: Extract<AssetResource, { readonly _tag: "attachment" }>) {
    const { attachmentId, disposition, renderIntent } = resource;
    const isApp = renderIntent === "mcp-app";
    if (!isApp && (disposition !== "inline" || !isHtmlRenderAttachmentId(attachmentId))) return [];
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.findAttachmentThread(attachmentId);
    if (thread?.isolation !== "vm") return [];
    const hosts = yield* hostsOf(thread.id);
    if (hosts.downloadHosts.length === 0) return [];
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const filePath = resolveAttachmentPathById({ attachmentsDir, attachmentId });
    if (filePath === null) return [];
    if (isApp) {
      const start = yield* readText(filePath, { bytesToRead: STORED_CSP_BYTES });
      const asked = mcpAppHosts(readStoredMcpAppCsp(start));
      return vmPageBlockedHosts(hosts, asked).slice(0, MAX_ASKED_PAGE_HOSTS);
    }
    const { size } = yield* (yield* FileSystem.FileSystem).stat(filePath);
    const end = yield* readText(filePath, {
      offset: Math.max(0, Number(size) - ASKED_HOSTS_BYTES),
      bytesToRead: ASKED_HOSTS_BYTES,
    });
    return vmPageBlockedHosts(hosts, (ASKED_HOSTS.exec(end)?.[1] ?? "").split(",").filter(Boolean));
  },
  Effect.catch((cause) =>
    Effect.logWarning("Could not tell which hosts a VM thread's page is refused.", { cause }).pipe(
      Effect.as([]),
    ),
  ),
);
