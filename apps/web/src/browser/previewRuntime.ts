import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import type { PreviewRuntime, PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { isPreviewSupportedInRuntime } from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  readEnvironmentSupportsServerBrowser,
  readEnvironmentSupportsVmPreviews,
  readThreadShell,
  useEnvironmentSupportsServerBrowser,
  useEnvironmentSupportsVmPreviews,
} from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentHttpUnavailable, useEnvironmentHttpUnavailable } from "~/state/session";
import { isUnstartedThread, useIsUnstartedThread, useIsVmThread } from "~/state/vmThread";

import { tunnelsEnvironmentLoopback } from "./browserTargetResolver";

export const UNSTARTED_THREAD_BROWSER_REASON = msg("The browser opens after the first message.");

/** Whether this desktop loads the environment's localhost itself: it is local, or its tunnel is on. */
const desktopLoadsLoopbackAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const target = get(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target;
    if (!tunnelsEnvironmentLoopback(target)) return true;
    const config = get(environmentServerConfigsAtom).get(environmentId);
    return config !== undefined && allowsPreviewTunnel(config);
  }).pipe(Atom.withLabel(`preview:desktop-loads-loopback:${environmentId}`)),
);

const readIsVmThread = (threadRef: ScopedThreadRef) =>
  readThreadShell(threadRef)?.isolation === "vm";

export function previewRuntimeFor(threadRef: ScopedThreadRef): PreviewRuntime | undefined {
  const { environmentId } = threadRef;
  // Only the browser the server keeps for the VM reaches it. Any other opens the host's ports.
  if (readIsVmThread(threadRef)) return "server";
  if (!readEnvironmentSupportsServerBrowser(environmentId)) return undefined;
  // Without its tunnel, another environment's tabs stream from it, as on the web.
  if (
    isPreviewSupportedInRuntime() &&
    environmentId !== appAtomRegistry.get(primaryEnvironmentIdAtom) &&
    appAtomRegistry.get(desktopLoadsLoopbackAtom(environmentId))
  ) {
    return undefined;
  }
  return "server";
}

export function alternatePreviewRuntime(
  environmentId: EnvironmentId,
  primaryEnvironmentId: EnvironmentId | null,
  serverBrowser: boolean,
  desktopLoadsLoopback: boolean,
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "vm"> | null | undefined,
): PreviewRuntime | null {
  if (!snapshot || snapshot.vm || !serverBrowser || !isPreviewSupportedInRuntime()) return null;
  if (environmentId === primaryEnvironmentId) return null;
  if (snapshot.runtime === "server") return desktopLoadsLoopback ? "desktop" : null;
  return "server";
}

export function useDesktopLoadsLoopback(environmentId: EnvironmentId): boolean {
  return useAtomValue(desktopLoadsLoopbackAtom(environmentId));
}

// Both runtimes reach a remote environment's pages over its HTTP (tunnel or stream).
export function isPreviewAvailableFor(threadRef: ScopedThreadRef): boolean {
  const { environmentId } = threadRef;
  if (readEnvironmentHttpUnavailable(environmentId)) return false;
  if (isUnstartedThread(readThreadShell(threadRef))) return false;
  return readIsVmThread(threadRef)
    ? readEnvironmentSupportsVmPreviews(environmentId)
    : isPreviewSupportedInRuntime() || readEnvironmentSupportsServerBrowser(environmentId);
}

export function usePreviewAvailable(threadRef: ScopedThreadRef | null): boolean {
  const environmentId = threadRef?.environmentId ?? null;
  const vmThread = useIsVmThread(threadRef);
  const unstarted = useIsUnstartedThread(threadRef);
  const serverBrowser = useEnvironmentSupportsServerBrowser(environmentId);
  const vmPreviews = useEnvironmentSupportsVmPreviews(environmentId);
  const httpUnavailable = useEnvironmentHttpUnavailable(environmentId);
  if (httpUnavailable || unstarted) return false;
  return vmThread ? vmPreviews : isPreviewSupportedInRuntime() || serverBrowser;
}

export function rendersServerTabNatively(
  environmentId: EnvironmentId,
  primaryEnvironmentId: EnvironmentId | null,
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "headless"> | null | undefined,
): boolean {
  return (
    isElectron &&
    snapshot?.runtime === "server" &&
    !snapshot.headless &&
    primaryEnvironmentId !== null &&
    environmentId === primaryEnvironmentId
  );
}

export function useRendersServerTabNatively(
  environmentId: EnvironmentId,
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "headless"> | null | undefined,
): boolean {
  return rendersServerTabNatively(environmentId, useAtomValue(primaryEnvironmentIdAtom), snapshot);
}
