export interface DeviceHubAccess {
  readonly httpBase: string;
  readonly wsBase: string;
  readonly query: Readonly<Record<string, string>>;
  readonly credentials: boolean;
  /** On an RTC route: the channel's WebSocket and fetch, which need no ticket or credentials. */
  readonly rtc?: {
    readonly webSocket: (url: string) => WebSocket;
    readonly fetch: typeof globalThis.fetch;
  };
}

export const withDeviceHubQuery = (url: string, access: DeviceHubAccess): string => {
  const entries = Object.entries(access.query);
  if (entries.length === 0) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${new URLSearchParams(entries).toString()}`;
};

export const openDeviceHubSocket = (access: DeviceHubAccess, url: string): WebSocket =>
  access.rtc === undefined ? new WebSocket(url) : access.rtc.webSocket(url);

export const deviceHubFetch = (
  access: DeviceHubAccess,
  url: string,
  init: RequestInit,
): Promise<Response> =>
  // oxlint-disable-next-line effecttsgo/global-fetch -- Device streams run without an Effect runtime.
  access.rtc === undefined ? fetch(url, init) : access.rtc.fetch(url, init);
