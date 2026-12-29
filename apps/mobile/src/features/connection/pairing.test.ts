import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { openedPairingLinkAtom, takePairingWebLink } from "./openedPairingLink";
import { buildPairingUrl, parsePairingUrl } from "./pairing";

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
    ]) {
      expect(parsePairingUrl(input)).toEqual({ host: "", code: "", encrypted: true });
    }
    expect(() =>
      resolveRemotePairingTarget({ pairingUrl: buildPairingUrl(link, "23456789ABCD") }),
    ).toThrow("Pairing URL is invalid.");
    expect(parsePairingUrl("mb").encrypted).toBe(false);
  });
});

describe("takePairingWebLink", () => {
  const fragment = "#token=23456789ABCD&env=e&nt=https://ntfy.example.com&mb=m";

  it("hands the form the whole link, and navigation nothing of it", () => {
    const routes = ["app", "nightly"].map((host) => {
      const link = `https://${host}.f10code.app/pair?autoConnect=1&routeFor=e&pairAgain=revoked${fragment}`;
      const route = takePairingWebLink(link);
      const opened = appAtomRegistry.get(openedPairingLinkAtom)!;
      expect(opened.link).toBe(link);
      expect(route).toBe(`f10code://connections/new?opened=${opened.id}`);
      return route;
    });
    // So that a second link lands on a form the first one already filled.
    expect(routes[0]).not.toBe(routes[1]);
  });

  it.each([
    "https://app.f10code.app/guest",
    "https://app.f10code.app/pair/x",
    "https://app.f10code.app/pairing",
    "https://app.f10code.app.evil.example/pair",
    "https://app.f10code.app@evil.example/pair",
    "https://evil.example/https://app.f10code.app/pair",
    "https://x@app.f10code.app/pair",
    "https://app.f10code.app:8443/pair",
    "http://app.f10code.app/pair",
    "f10code://app.f10code.app/pair",
  ])("leaves %s alone", (url) => {
    const before = appAtomRegistry.get(openedPairingLinkAtom);
    expect(takePairingWebLink(url + fragment)).toBe(url + fragment);
    expect(appAtomRegistry.get(openedPairingLinkAtom)).toBe(before);
  });
});
