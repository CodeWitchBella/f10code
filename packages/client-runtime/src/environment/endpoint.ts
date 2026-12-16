import { RTC_ENV_HTTP_PATH_PREFIX } from "@t3tools/shared/devProxy";

export * from "@t3tools/shared/advertisedEndpoint";

/**
 * Where an environment's routes start: its origin, or on an RTC route the app's same-origin
 * prefix for that environment (`/__f10/env/<id>/`), which a Service Worker serves.
 */
export const environmentApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  if (!url.pathname.startsWith(RTC_ENV_HTTP_PATH_PREFIX)) url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

/** `pathname` (or a server's root-relative URL with query) resolved under the environment's base. */
export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string =>
  new URL(pathname.replace(/^\/+/, ""), environmentApiBaseUrl(httpBaseUrl)).toString();
