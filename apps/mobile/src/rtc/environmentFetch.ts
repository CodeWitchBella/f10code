import { fetch as expoFetch } from "expo/fetch";
import * as Option from "effect/Option";

import { appAtomRegistry } from "../state/atom-registry";
import { environmentSession } from "../state/session";
import { mobileLoopbackBridge } from "./mobileLoopbackBridge";

export type EnvironmentFetch = (
  url: string,
  init?: { readonly signal?: AbortSignal; readonly headers?: Record<string, string> },
) => Promise<Pick<Response, "ok" | "status" | "headers" | "body" | "text" | "arrayBuffer">>;

const notConnected = () => Promise.reject(new TypeError("RTC HTTP: not connected"));

/**
 * For a loopback bridge URL (an RTC route), `fetch` on the route's channel: the bridge serves
 * native loaders, never the app's own requests. Undefined for any other URL.
 */
export function rtcFetchFor(url: string): typeof globalThis.fetch | undefined {
  const environmentId = mobileLoopbackBridge()?.environmentOf(url);
  if (environmentId === undefined) return undefined;
  const prepared = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  return (Option.isSome(prepared) ? prepared.value.rtcHttp?.fetch : undefined) ?? notConnected;
}

/** `fetch` for the app's own reads of an environment URL; expo/fetch (file:// too) off RTC. */
export const environmentFetch = (url: string): EnvironmentFetch => rtcFetchFor(url) ?? expoFetch;
