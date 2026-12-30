import { describe, expect, it } from "vite-plus/test";

import {
  deviceLoopbackAddress,
  isPublicFaviconHost,
  nativeDeviceLoopbackAddress,
} from "./hostClassification.ts";

describe("isPublicFaviconHost", () => {
  it("treats public hosts as public", () => {
    for (const host of [
      "github.com",
      "www.google.com",
      "t3.chat",
      "sub.domain.example.co.uk",
      "8.8.8.8",
      "1.1.1.1",
      "100.200.1.1",
      "172.32.0.1",
      "192.167.1.1",
      "11.0.0.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(true);
    }
  });

  it("detects private IPv4 ranges", () => {
    for (const host of [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "127.0.0.1",
      "192.168.1.10",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });

  it("detects the Tailscale 100.64.0.0/10 range", () => {
    for (const host of ["100.64.0.1", "100.100.100.100", "100.126.17.15", "100.127.255.255"]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
    expect(isPublicFaviconHost("100.63.255.255")).toBe(true);
    expect(isPublicFaviconHost("100.128.0.1")).toBe(true);
  });

  it("detects private host names and suffixes", () => {
    for (const host of [
      "localhost",
      "air",
      "printer.local",
      "localhost.localdomain",
      "api.internal",
      "router.home.arpa",
      "home.arpa",
      "box.tailnet.ts.net",
      "AIR.TAILE8BEA7.TS.NET",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });
});

describe("deviceLoopbackAddress", () => {
  const LOOPBACK = [
    "http://localhost:5173/a",
    "HTTPS://LOCALHOST",
    "//localhost:5173",
    "http://app.localhost:3000",
    "http://localhost.:3000",
    "http://127.0.0.2:80",
    "http://127.1",
    "http://0177.0.0.1",
    "http://0x7f.0.0.1",
    "http://2130706433",
    "http://0",
    "http://[::1]:3000",
    "http://[0:0:0:0:0:0:0:1]",
    "http://[::]",
    "http://[::ffff:127.0.0.1]",
    "http://[::ffff:7f00:1]",
    "http://user:pass@localhost:3000",
    "http:/\\localhost",
    "http:localhost",
    " http://local\nhost",
    "http://localhost \u0001",
    "http://%6cocalhost",
    "http://%5B::1%5D:3000/x",
    "http://ｌｏｃａｌｈｏｓｔ",
    "http://127。0。0。1",
    "http://localhost.localdomain:3000",
    "http://localhost4.localdomain4",
    "http://localhost6",
    "http://IP6-localhost",
    "http://ip6-loopback.",
  ];
  const ELSEWHERE = [
    "https://example.com/?next=http://localhost",
    "https://example.com/@localhost",
    "https://localhost.example.com",
    "https://notlocalhost",
    "http://localhost@example.com:80/a b",
    "http://192.168.1.5:3000",
    "http://128.0.0.1",
    "http://[fe80::1]",
    "http://[2001:db8::1]:80",
    "https://例え.テスト/a",
    "https://bücher.example",
    "https://b%C3%BCcher.example",
    "https://my_bucket.s3.amazonaws.com/a.png",
    "https://localhost4.example.com",
    "https://παράδειγμα.рф",
    "data:image/png;base64,AAAA",
    "mailto:a@localhost",
  ];

  it("finds this device where the URL parser does", () => {
    for (const url of LOOPBACK) {
      expect(deviceLoopbackAddress(url, "https://base.example"), url).not.toBeNull();
      expect(nativeDeviceLoopbackAddress(url), url).not.toBeNull();
    }
    for (const url of ELSEWHERE) {
      expect(deviceLoopbackAddress(url), url).toBeNull();
      expect(nativeDeviceLoopbackAddress(url), url).toBeNull();
    }
    expect(deviceLoopbackAddress("//localhost:3000", "http://base.example")).toBe("localhost:3000");
    expect(deviceLoopbackAddress("http://bad host")).toBe("http://bad host");
    expect(nativeDeviceLoopbackAddress("http://a@app.localhost:3000/x")).toBe("app.localhost:3000");
  });

  // Browsers drop these from a host, so any of them can hide a name from a comparison.
  it("finds it behind every character a host may hide", () => {
    const missed: string[] = [];
    let hidden = 0;
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      if (!/[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Zs}]/u.test(char)) continue;
      for (const url of [
        `http://local${char}host:3000/a.png`,
        `http://local${encodeURIComponent(char)}host:3000/a.png`,
        `http://localhost${char}`,
        `http://localhost.${char}`,
        `http://12${char}7.0.0.1`,
        `${char}http://localhost`,
        `ht${char}tp://localhost`,
      ]) {
        const parsed = URL.canParse(url) ? new URL(url) : null;
        if (parsed !== null && !["localhost", "localhost.", "127.0.0.1"].includes(parsed.hostname))
          continue;
        if (parsed !== null) hidden += 1;
        if (deviceLoopbackAddress(url) === null || nativeDeviceLoopbackAddress(url) === null) {
          missed.push(JSON.stringify(url));
        }
      }
    }
    expect(missed).toEqual([]);
    expect(hidden).toBeGreaterThan(1000);
  });
});
