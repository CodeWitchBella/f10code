// Agent HTML on desktop over an RTC route. A sandboxed frame never reaches the app's Service
// Worker, so its document and relative files load from `f10render://<grantId>/`, which main hands
// back to this window. A grant id stands for one environment and one asset token's prefix; the
// token never leaves this window, and a request can't name a path outside that prefix.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DESKTOP_RENDER_FRAME_SCHEME, RTC_ENV_HTTP_PATH_PREFIX } from "@t3tools/shared/devProxy";
import { framedAssetUrl } from "@t3tools/shared/htmlRender";

/** The least recently used grant goes first; its token expires within the hour anyway. */
const MAX_GRANTS = 256;
const ASSET_PATH = /^\/api\/assets\/([^/]+)\/(.*)$/;
// Encoded separators or dots could become a new path segment in the server's router.
const UNSAFE_PATH = /%2f|%5c|%2e|\\|\/\//i;

interface RenderGrant {
  readonly environmentId: EnvironmentId;
  readonly prefix: string;
  /** For a VM thread's `html_render` page; every other page stays offline whatever its headers say. */
  readonly vmPage: boolean;
}

const grantKey = ({ environmentId, prefix, vmPage }: RenderGrant) =>
  `${environmentId}\n${prefix}\n${vmPage}`;

const grants = new Map<string, RenderGrant>();
const grantIds = new Map<string, string>();

export function desktopRenderFramesSupported(): boolean {
  return typeof window !== "undefined" && window.desktopBridge?.supportsRenderFrames?.() === true;
}

/** Moves a grant to the newest end, so a render that still loads files keeps it. */
function touchGrant(grantId: string): RenderGrant | undefined {
  const grant = grants.get(grantId);
  if (grant === undefined) return undefined;
  grants.delete(grantId);
  grants.set(grantId, grant);
  return grant;
}

function newGrantId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The frame URL for an environment document: `f10render://<grantId>/<file>` for an asset under
 * this app's RTC prefix on desktop, otherwise the asset's own. Marked as framed either way, for the
 * server's header and page guard; a grant hides the token, so nothing can mark the address later.
 */
export function renderFrameUrl(address: string, vmPage = false): string {
  const src = framedAssetUrl(address);
  if (!desktopRenderFramesSupported()) return src;
  const url = URL.parse(src, window.location.href);
  if (url === null || url.origin !== window.location.origin) return src;
  if (!url.pathname.startsWith(RTC_ENV_HTTP_PATH_PREFIX)) return src;
  const rest = url.pathname.slice(RTC_ENV_HTTP_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  const asset = slash > 0 ? ASSET_PATH.exec(rest.slice(slash)) : null;
  if (asset === null) return src;
  let environmentId: EnvironmentId;
  try {
    environmentId = decodeURIComponent(rest.slice(0, slash)) as EnvironmentId;
  } catch {
    return src;
  }
  const prefix = `/api/assets/${asset[1]}/`;
  const key = grantKey({ environmentId, prefix, vmPage });
  let grantId = grantIds.get(key);
  if (grantId !== undefined) {
    touchGrant(grantId);
  } else {
    grantId = newGrantId();
    grantIds.set(key, grantId);
    grants.set(grantId, { environmentId, prefix, vmPage });
    if (grants.size > MAX_GRANTS) {
      const [oldestId, oldest] = grants.entries().next().value!;
      grants.delete(oldestId);
      grantIds.delete(grantKey(oldest));
    }
  }
  return `${DESKTOP_RENDER_FRAME_SCHEME}://${grantId}/${asset[2]}${url.search}${url.hash}`;
}

/** The environment request for a render frame's load, or the status that refuses it. */
export function renderFrameTarget(request: {
  readonly grantId: string;
  readonly method: string;
  readonly path: string;
}):
  | { readonly environmentId: EnvironmentId; readonly path: string; readonly vmPage: boolean }
  | number {
  if (request.method !== "GET" && request.method !== "HEAD") return 405;
  if (!request.path.startsWith("/")) return 404;
  const grant = touchGrant(request.grantId);
  if (grant === undefined) return 404;
  const query = request.path.indexOf("?");
  const pathname = query < 0 ? request.path : request.path.slice(0, query);
  if (UNSAFE_PATH.test(pathname)) return 404;
  return {
    environmentId: grant.environmentId,
    path: `${grant.prefix}${request.path.slice(1)}`,
    vmPage: grant.vmPage,
  };
}
