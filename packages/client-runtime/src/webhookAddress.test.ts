import { describe, expect, it } from "vite-plus/test";

import { webhookAddress } from "./webhookAddress.ts";

const endpoint = { path: "/api/hooks/aWQ/tok", url: null, hasSecret: false };
const OWN = "http://127.0.0.1:3773";

describe("webhookAddress", () => {
  it("never offers a URL while the server takes no webhooks", () => {
    const off = webhookAddress(endpoint, null, OWN);
    expect(off).toMatchObject({ address: endpoint.path, copyable: false });
    expect(off.note).toMatch(/off on this server/);
    expect(webhookAddress(endpoint, "hidden", OWN).copyable).toBe(false);
  });

  it("uses the public address as it is, and says who can reach the listener's own", () => {
    expect(
      webhookAddress(endpoint, { url: "https://example.com/f10/", public: true }, OWN),
    ).toEqual({
      address: "https://example.com/f10/api/hooks/aWQ/tok",
      copyable: true,
      note: null,
    });
    const local = webhookAddress(endpoint, { url: "http://127.0.0.1:8787", public: false }, OWN);
    expect(local.address).toBe("http://127.0.0.1:8787/api/hooks/aWQ/tok");
    expect(local.note).toMatch(/^Only the server's own computer/);
    const lan = webhookAddress(endpoint, { url: "http://192.168.1.20:8787", public: false }, OWN);
    expect(lan.note).toMatch(/isn't encrypted/);
  });

  it("falls back to the environment's own address without a gateway", () => {
    expect(webhookAddress(endpoint, undefined, OWN).address).toBe(`${OWN}${endpoint.path}`);
  });
});
