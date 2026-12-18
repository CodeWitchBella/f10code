import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps this app's deep links that carry an encoded pairing url", () => {
    const query = "pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token";
    for (const scheme of ["f10code", "f10code-dev", "f10code-preview"]) {
      expect(extractPairingUrlFromQrPayload(`${scheme}://pair?${query}`)).toBe(
        "https://remote.example.com/pair#token=pairing-token",
      );
    }
    // Upstream's app link is for upstream's app, so it stays as scanned.
    expect(extractPairingUrlFromQrPayload(`t3code://pair?${query}`)).toBe(`t3code://pair?${query}`);
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
      encrypted: false,
    });
  });

  it("never turns an encrypted link into a host and code for cookie pairing", () => {
    const link = "https://f10.example.com/pair#token=23456789ABCD&env=e&sig=s&kem=k&nt=n&mb=m";
    for (const input of [
      link,
      link.slice(link.indexOf("#") + 1),
      "https://f10.example.com/?mb=m",
      // `new URL` strips these, so `e\tnv` reaches the parser as `env`.
      "https://w.example/pair#token=23456789ABCD&e\tnv=e&s\nig=s&k\tem=k&n\tt=n&m\rb=m",
      extractPairingUrlFromQrPayload(`f10code://pair?pairingUrl=${encodeURIComponent(link)}`),
    ]) {
      expect(parsePairingUrl(input)).toEqual({ host: "", code: "", encrypted: true });
    }
    expect(() =>
      resolveRemotePairingTarget({ pairingUrl: buildPairingUrl(link, "23456789ABCD") }),
    ).toThrow("Pairing URL is invalid.");
    expect(parsePairingUrl("mb").encrypted).toBe(false);
  });
});
