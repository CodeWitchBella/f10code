import { describe, expect, it } from "vite-plus/test";

import { pageNetworkHeaders, readPageHosts } from "./pageNetwork.ts";

describe("pageNetworkHeaders", () => {
  it("allows no address that the VM proxy would refuse", () => {
    const entries = ["Api.Example.com.", "*.example.org"];
    const headers = pageNetworkHeaders(entries)!;
    const patterns = [...headers.connectionAllowlist.matchAll(/"([^"]+)"/g)].map(
      ([, pattern]) => new URLPattern(pattern!),
    );
    for (const [url, allowed] of [
      ["https://api.example.com/a/b?c#d", true],
      ["https://a.example.org/", true],
      ["https://a.b.example.org/", true],
      ["https://example.org/", false],
      ["https://.example.org/", false],
      ["https://evilexample.org/", false],
      ["https://a.example.org.evil.com/", false],
      ["https://example.com/", false],
      ["https://x.api.example.com/", false],
      ["https://api.example.com:8443/", false],
      ["http://api.example.com/", false],
      ["https://evil.com/https://api.example.com/", false],
    ] as const) {
      expect([url, patterns.some((pattern) => pattern.test(url))]).toEqual([url, allowed]);
    }
    expect(readPageHosts(headers.connectionAllowlist)).toEqual([
      "api.example.com",
      "*.example.org",
    ]);
  });

  it("leaves out what the headers can't hold a page to, and stays offline without hosts", () => {
    for (const entry of [
      "localhost",
      "app.localhost",
      "*.local",
      "printer.local",
      "f10.t3.internal",
      "1.0.0.127.in-addr.arpa",
      "127.0.0.1",
      "0x7f.1",
      "[::1]",
      "*",
      "*.com",
      "a.*.example.com",
      "example.com:8443",
      "https://example.com",
      'example.com" "https://evil.com',
      "example.com; frame-src *",
      "bücher.example",
      "",
    ]) {
      expect(pageNetworkHeaders([entry]), entry).toBeNull();
    }
    expect(pageNetworkHeaders([])).toBeNull();
    expect(
      pageNetworkHeaders(Array.from({ length: 2_000 }, (_, n) => `host-${n}.example.com`)),
    ).toBeNull();
  });
});
