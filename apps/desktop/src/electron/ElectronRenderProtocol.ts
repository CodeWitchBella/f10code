import type {
  DesktopRenderFrameControl,
  DesktopRenderFrameReply,
  DesktopRenderFrameRequest,
} from "@t3tools/contracts/ipc";
import {
  connectionAllowlistHeaders,
  DESKTOP_RENDER_FRAME_SCHEME,
  envResponseHeaders,
  withoutCrashingAllowlist,
} from "@t3tools/shared/devProxy";
import { pageNetworkHeaders, readPageHosts } from "@t3tools/shared/pageNetwork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Electron from "electron";

import { RENDER_FRAME_REQUEST_CHANNEL } from "../ipc/channels.ts";
import * as ElectronWindow from "./ElectronWindow.ts";

const HEAD_TIMEOUT_MS = 30_000;
const FORWARDED_HEADER = /^(?:accept|accept-language|range|if-[a-z-]+)$/;
const RENDER_FRAME_SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

type Reply = DesktopRenderFrameReply | null;

/** Replies in order: the head, then one per pull; null once the window's end of the port is gone. */
function receive(port: Electron.MessagePortMain) {
  const queued: Array<DesktopRenderFrameReply> = [];
  let waiter: ((reply: Reply) => void) | undefined;
  let closed = false;
  port.on("message", (event) => {
    const reply = event.data as DesktopRenderFrameReply;
    if (waiter === undefined) return void queued.push(reply);
    waiter(reply);
    waiter = undefined;
  });
  port.on("close", () => {
    closed = true;
    waiter?.(null);
    waiter = undefined;
  });
  port.start();
  return (control?: DesktopRenderFrameControl) => {
    if (control !== undefined && !closed) port.postMessage(control);
    const reply = queued.shift();
    if (reply !== undefined || closed) return Promise.resolve(reply ?? null);
    return new Promise<Reply>((resolve) => {
      waiter = resolve;
    });
  };
}

const empty = (status: number) => new Response(null, { status });

/**
 * Forwards one `f10render://<grantId>/…` load to the app window, which serves it from that grant
 * only (apps/web/src/rtc/serviceWorkerBridge.ts). GET and HEAD only: renders never post to assets.
 */
export async function forwardRenderFrameRequest(
  request: Request,
  webContents: Electron.WebContents | undefined,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return empty(405);
  if (webContents === undefined || webContents.isDestroyed()) return empty(503);
  const url = new URL(request.url);
  const message: DesktopRenderFrameRequest = {
    grantId: url.hostname,
    method: request.method,
    path: `${url.pathname}${url.search}`,
    headers: [...request.headers].filter(([name]) => FORWARDED_HEADER.test(name)),
  };
  const { port1, port2 } = new Electron.MessageChannelMain();
  const next = receive(port1);
  let open = true;
  const close = () => {
    if (open) port1.close();
    open = false;
  };
  const cancel = () => {
    if (open) port1.postMessage({ type: "cancel" } satisfies DesktopRenderFrameControl);
    close();
  };
  webContents.postMessage(RENDER_FRAME_REQUEST_CHANNEL, message, [port2]);
  // A window still loading, or an older page, never answers.
  const headTimeout = AbortSignal.timeout(HEAD_TIMEOUT_MS);
  const head = await Promise.race([
    next(),
    new Promise<Reply>((resolve) =>
      headTimeout.addEventListener("abort", () => resolve(null), { once: true }),
    ),
  ]);
  if (head?.type !== "head") {
    cancel();
    return empty(head === null ? 503 : 502);
  }
  const headers = new Headers(
    envResponseHeaders(head.headers as Array<[string, string]>, head.status),
  );
  // The frames' own sandbox, again for a render loaded top-level (no allow-same-origin either way).
  headers.append("content-security-policy", RENDER_FRAME_SANDBOX);
  // The server's own header is never passed on: an older one can't tell that this load is a frame,
  // any could let a page out, and a wrong one would crash the app. What it may add is hosts, for a
  // page the window opened as a VM thread's.
  const allowed = head.vmPage === true ? readPageHosts(headers.get("connection-allowlist")) : [];
  headers.delete("connection-allowlist");
  const offline = connectionAllowlistHeaders(headers.get("content-type"), head.status);
  for (const [name] of withoutCrashingAllowlist(
    [...headers, ...Object.entries(offline)],
    head.status,
  )) {
    if (!(name in offline)) continue;
    const network = pageNetworkHeaders(allowed);
    headers.set(name, network?.connectionAllowlist ?? offline[name]!);
    // Without it a page could frame an allowed host, whose document has a network of its own.
    if (network !== null) headers.append("content-security-policy", network.contentPolicy);
  }
  const status = head.status;
  // Env-relative redirects would resolve outside the grant.
  if (status < 200 || status > 599 || (status >= 300 && status < 400 && status !== 304)) {
    cancel();
    return empty(502);
  }
  if (request.method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
    cancel();
    return new Response(null, { status, headers });
  }
  const body = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        const reply = await next({ type: "pull" });
        if (reply?.type === "chunk") return controller.enqueue(new Uint8Array(reply.chunk));
        close();
        if (reply?.type === "end") controller.close();
        else controller.error(new Error("The render's response failed."));
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status, headers });
}

export class ElectronRenderProtocol extends Context.Service<
  ElectronRenderProtocol,
  { readonly register: Effect.Effect<void, never, Scope.Scope> }
>()("@t3tools/desktop/electron/ElectronRenderProtocol") {}

const make = Effect.gen(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const context = yield* Effect.context<never>();
  const currentWindow = () =>
    Effect.runPromiseWith(context)(electronWindow.currentMainOrFirst).then(
      (window) => Option.getOrUndefined(window)?.webContents,
    );
  // The default session only: preview partitions never resolve this scheme.
  const register = Effect.acquireRelease(
    Effect.sync(() =>
      Electron.protocol.handle(DESKTOP_RENDER_FRAME_SCHEME, async (request) =>
        forwardRenderFrameRequest(request, await currentWindow()),
      ),
    ),
    () => Effect.sync(() => Electron.protocol.unhandle(DESKTOP_RENDER_FRAME_SCHEME)),
  ).pipe(Effect.withSpan("desktop.electron.renderProtocol.register"));
  return ElectronRenderProtocol.of({ register });
});

export const layer = Layer.effect(ElectronRenderProtocol, make);
