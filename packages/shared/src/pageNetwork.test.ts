import { describe, expect, it } from "vite-plus/test";

import {
  pageNetworkHeaders,
  readPageHosts,
  vmAllowsLoad,
  vmPageBlockedHosts,
  vmPageHosts,
} from "./pageNetwork.ts";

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

describe("vmAllowsLoad", () => {
  const allowlist = ["Api.Example.com.", "*.example.org", "*.t3.internal", "*.localhost"];

  it("loads from no address that the VM proxy would refuse", () => {
    for (const [url, allowed] of [
      ["https://api.example.com", true],
      ["https://api.example.com/a?b=https://evil.example#c", true],
      ["HTTPS://API.example.com.:443/", true],
      ["https://a.b.example.org/x", true],
      ["data:image/png;base64,AAAA", true],
      ["blob:https://app.invalid/1", true],
      ["https://evil.example/?leak", false],
      ["https://example.org/", false],
      ["https://.example.org/", false],
      ["https://evilexample.org/", false],
      ["https://a.example.org.evil.example/", false],
      ["http://api.example.com/", false],
      ["https://api.example.com:8443/", false],
      ["https://api.example.com@evil.example/", false],
      ["https://api.example.com:443@evil.example/", false],
      ["https://evil.example\\@api.example.com/", false],
      ["https://api.example.com\\.evil.example/", false],
      ["https://api.example.com\t.evil.example/", false],
      ["https://evil.example%2F.example.org/", false],
      ["https:api.example.com/", false],
      ["//api.example.com/", false],
      ["https://\u0430pi.example.com/", false],
      ["https://127.0.0.1/", false],
      ["https://0x7f.1/", false],
      ["https://[::1]/", false],
      ["https://x.t3.internal/", false],
      ["https://a.localhost/", false],
      ["file:///etc/passwd", false],
      ["", false],
    ] as const) {
      expect([url, vmAllowsLoad(allowlist, url)]).toEqual([url, allowed]);
    }
  });

  it("loads from no host while the allowlist isn't known", () => {
    expect(vmAllowsLoad(undefined, "https://api.example.com/")).toBe(false);
    expect(vmAllowsLoad(undefined, "data:,x")).toBe(true);
  });
});

describe("the pages of a VM with download-only hosts", () => {
  const hosts = {
    allowlist: [
      "*.example.com",
      "www.example.com",
      "*.cdn.test",
      "a.cdn.test",
      "open.test",
      "r.mirror.test",
    ],
    downloadHosts: [
      { host: "npm.example.com", registry: "npm" },
      { host: "*.a.cdn.test" },
      { host: "down.test" },
      { host: "open.test" },
      { host: "*.mirror.test" },
    ],
  };

  it("load from no entry that has a download-only name in it", () => {
    expect(vmPageHosts(hosts)).toEqual(["www.example.com", "a.cdn.test", "r.mirror.test"]);
  });

  it("tell which entries, the host itself first, must take all requests for a host they asked for", () => {
    expect(
      vmPageBlockedHosts(hosts, [
        "www.example.com",
        "Other.example.com.",
        "npm.example.com",
        "down.test",
        "r.mirror.test",
        "s.mirror.test",
        "*.example.com",
        "blocked.test",
        "f10.t3.internal",
      ]),
    ).toEqual([
      { hostname: "other.example.com", allow: ["other.example.com"] },
      { hostname: "npm.example.com", allow: ["npm.example.com"] },
      { hostname: "down.test", allow: ["down.test"] },
      { hostname: "s.mirror.test", allow: ["s.mirror.test"] },
      { hostname: "*.example.com", allow: ["*.example.com", "npm.example.com"] },
    ]);
  });
});
