import { RTC_ENV_HTTP_PATH_PREFIX } from "@t3tools/shared/devProxy";
import { isLoopbackBridgeBase } from "@t3tools/shared/rtc/loopback";

export * from "@t3tools/shared/advertisedEndpoint";

/**
 * Where an environment's routes start: its origin, or on an RTC route the app's same-origin
 * prefix for that environment (`/__f10/env/<id>/`), which a Service Worker serves, or on mobile
 * the loopback bridge's `http://127.0.0.1:<port>/<secret>/`.
 */
export const environmentApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  if (!url.pathname.startsWith(RTC_ENV_HTTP_PATH_PREFIX) && !isLoopbackBridgeBase(url)) {
    url.pathname = "/";
  }
  url.search = "";
  url.hash = "";
  return url.toString();
};

/** `pathname` (or a server's root-relative URL with query) resolved under the environment's base. */
export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string =>
  new URL(pathname.replace(/^\/+/, ""), environmentApiBaseUrl(httpBaseUrl)).toString();
