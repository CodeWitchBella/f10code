import { describe, expect, it } from "vite-plus/test";

import { deviceLoopbackAddress, isPublicFaviconHost } from "./hostClassification.ts";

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
    "http://127.0.0.1",
    "http://127.0.0.2:80",
    "http://127.1",
    "http://0177.0.0.1",
    "http://0x7f.0.0.1",
    "http://2130706433",
    "http://0.0.0.0:3000",
    "http://0",
    "http://[::1]:3000",
    "http://[0:0:0:0:0:0:0:1]",
    "http://[::]",
    "http://[::ffff:127.0.0.1]",
    "http://[::ffff:7f00:1]",
    "http://user:pass@localhost:3000",
    "http:/\\localhost",
    " http://local\nhost",
    "http://%6cocalhost",
    "http://ｌｏｃａｌｈｏｓｔ",
    "http://127。0。0。1",
  ];
  const ELSEWHERE = [
    "https://example.com/?next=http://localhost",
    "https://example.com/@localhost",
    "https://localhost.example.com",
    "https://notlocalhost",
    "http://localhost@example.com",
    "http://192.168.1.5:3000",
    "http://10.0.0.127",
    "http://128.0.0.1",
    "http://[fe80::1]",
    "http://[2001:db8::1]",
    "http://[::ffff:192.168.0.1]",
  ];

  it("finds every spelling of this device, and agrees with the browser's URL parser", () => {
    for (const url of LOOPBACK) {
      expect(deviceLoopbackAddress(url), url).not.toBeNull();
      const { hostname } = new URL(url, "http://base.example");
      expect(deviceLoopbackAddress(`http://${hostname}`), hostname).not.toBeNull();
    }
    for (const url of ELSEWHERE) expect(deviceLoopbackAddress(url), url).toBeNull();
    for (const text of ["", "/localhost", "localhost:3000", "mailto:a@localhost", "data:,x"]) {
      expect(deviceLoopbackAddress(text), text).toBeNull();
    }
    expect(deviceLoopbackAddress("http://a@app.localhost:3000/x")).toBe("app.localhost:3000");
    expect(deviceLoopbackAddress("http://%5B::1%5D:3000/x")).toBe("[::1]:3000");
  });
});
