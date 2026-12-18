import { describe, expect, it } from "vite-plus/test";

import { deriveWsBaseUrl, environmentEndpointUrl, normalizeHttpBaseUrl } from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });

  it("resolves server paths under an RTC route's prefix, and at the root elsewhere", () => {
    const rtc = "https://app.example/__f10/env/env-1/";
    expect(environmentEndpointUrl(rtc, "/api/assets/t.s/a%20b.png?x=1")).toBe(
      "https://app.example/__f10/env/env-1/api/assets/t.s/a%20b.png?x=1",
    );
    const loopback = `http://127.0.0.1:4100/${"A".repeat(22)}/`;
    expect(environmentEndpointUrl(loopback, "/api/auth/session")).toBe(
      `${loopback}api/auth/session`,
    );
    expect(environmentEndpointUrl("http://127.0.0.1:4100/short/", "/api/auth/session")).toBe(
      "http://127.0.0.1:4100/api/auth/session",
    );
    expect(environmentEndpointUrl("https://desk.example/some/path?q", "/api/auth/session")).toBe(
      "https://desk.example/api/auth/session",
    );
  });
});
