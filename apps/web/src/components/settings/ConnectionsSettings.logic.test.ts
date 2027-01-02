import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import { __resetRtcPairingRequestForTests, takeRtcPairingRequest } from "../../rtc/rtcPairingGate";
import {
  gatewayAccessSections,
  isServerNetworkAccessible,
  resolveLocalVersionStatusLabel,
  parsePairingUrlFields,
  parseRemotePairingFields,
} from "./ConnectionsSettings.logic";

// F9: a device paired without access:read gets a note, not the gateway's settings or devices.
describe("gatewayAccessSections", () => {
  it("shows a gateway's access sections only with access:read", () => {
    const narrow = { gateway: true, connected: true, canReadAccess: false };
    expect(gatewayAccessSections(narrow)).toEqual({
      waitingNote: false,
      noAccessNote: true,
      remoteAccess: false,
      devices: false,
    });
    expect(gatewayAccessSections({ ...narrow, canReadAccess: true })).toMatchObject({
      noAccessNote: false,
      remoteAccess: true,
      devices: true,
    });
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
describe("RTC pairing links", () => {
  const link =
    "https://f10.example.com/pair#token=23456789ABCD&env=6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f&sig=AtmNkqRy4mfmV_xZuyfIoPWX1PMRo-P0MKpVglM4YrZji2ejZsOQktbm6Tx0sbjzQA&kem=Aita1LjZWcvNHkoAPvuQEhGQhkpkE8A4fEiUI0TAszgxpqNnTgohzdRU70_cX8p2ag&nt=https://ntfy.example.com&mb=f10-in-abcdEFGH1234-R_wg58fhOhP7_iJjkdXT6g";
  const damaged = "https://f10.example.com/pair#token=23456789ABCD&sig=short";

  it("keeps the whole link, fragment included, and never offers it as cookie pairing", () => {
    expect(parsePairingUrlFields(link)).toBeNull();
    expect(parseRemotePairingFields({ host: link, pairingCode: "" })).toEqual({
      kind: "rtc",
      pairingLink: link,
    });
  });

  it("needs a well-formed code for a link without one", () => {
    const codeless = link.replace("token=23456789ABCD&", "");
    expect(parsePairingUrlFields(codeless)).toBeNull();
    for (const pairingCode of ["", "2345-6789", "2345-6789-ABC1"]) {
      expect(() => parseRemotePairingFields({ host: codeless, pairingCode })).toThrow();
    }
    expect(parseRemotePairingFields({ host: codeless, pairingCode: "2345-6789-abcd" })).toEqual({
      kind: "rtc",
      pairingLink: codeless,
      pairingCode: "2345-6789-abcd",
    });
    __resetRtcPairingRequestForTests();
    const history = { state: null, replaceState: () => {} };
    expect(takeRtcPairingRequest("/pair", history, codeless)?._tag).toBe("NeedsCode");
    __resetRtcPairingRequestForTests();
  });

  it("refuses a damaged RTC link instead of sending its code to the link's host", () => {
    expect(parsePairingUrlFields(damaged)).toBeNull();
    expect(() => parseRemotePairingFields({ host: damaged, pairingCode: "" })).toThrow();
  });

  it("pairs no guest link as an environment", () => {
    const guest = `${link.replace("/pair#", "/guest#")}&g=q83vEjRWeJASNFZ4kBI0Vg`;
    expect(parsePairingUrlFields(guest)).toBeNull();
    expect(() => parseRemotePairingFields({ host: guest, pairingCode: "" })).toThrow(
      "This is a guest link.",
    );
    __resetRtcPairingRequestForTests();
    const history = { state: null, replaceState: () => {} };
    expect(takeRtcPairingRequest("/pair", history, guest)).toEqual({ _tag: "Guest" });
    __resetRtcPairingRequestForTests();
  });
});

describe("takeRtcPairingRequest", () => {
  const replaceState = (url: string) => {
    const calls: Array<string> = [];
    return {
      history: {
        state: null,
        replaceState: (_state: unknown, _unused: string, next?: string | URL | null) =>
          void calls.push(String(next)),
      },
      calls,
      url,
    };
  };

  it("takes a damaged RTC link out of the URL before cookie pairing can read its token", () => {
    __resetRtcPairingRequestForTests();
    const page = replaceState("https://f10.example.com/pair#token=23456789ABCD&sig=short");
    expect(takeRtcPairingRequest("/pair", page.history, page.url)).toEqual({ _tag: "Invalid" });
    expect(page.calls).toEqual(["https://f10.example.com/pair"]);
    expect(getPairingTokenFromUrl(new URL(page.calls[0]!))).toBeNull();
    // The route reload after stripping still sees the refusal, not a plain /pair.
    expect(takeRtcPairingRequest("/pair", page.history, page.calls[0]!)).toEqual({
      _tag: "Invalid",
    });
    expect(takeRtcPairingRequest("/", page.history, "https://f10.example.com/")).toBeNull();
  });

  it("leaves ordinary pairing links to cookie pairing", () => {
    __resetRtcPairingRequestForTests();
    const page = replaceState("https://f10.example.com/pair#token=23456789ABCD");
    expect(takeRtcPairingRequest("/pair", page.history, page.url)).toBeNull();
    expect(page.calls).toEqual([]);
  });
});
