import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { __resetRtcPairingRequestForTests, takeRtcPairingRequest } from "../../rtc/rtcPairingGate";
import type { ServerClientSessionRecord } from "~/environments/primary";
import {
  gatewayAccessSections,
  isServerNetworkAccessible,
  parsePairingUrlFields,
  parseRemotePairingFields,
  resolveCurrentOriginPairingUrl,
  resolveLocalVersionStatusLabel,
  selectQrEndpointOption,
  sortDesktopClientSessions,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["t3code://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://t3.localhost:3773/settings/connections", null],
    ["http://t3.localhost.:3773/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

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

describe("sortDesktopClientSessions", () => {
  it("puts the current session first, then connected ones, then newest issued", () => {
    const session = (sessionId: string, issuedAt: string, current = false, connected = false) =>
      ({ sessionId, issuedAt, current, connected }) as unknown as ServerClientSessionRecord;
    const sorted = sortDesktopClientSessions([
      session("old", "2026-01-01T00:00:00.000Z"),
      session("connected", "2026-01-02T00:00:00.000Z", false, true),
      session("new", "2026-01-03T00:00:00.000Z"),
      session("current", "2025-12-01T00:00:00.000Z", true),
    ]);
    expect(sorted.map((entry) => entry.sessionId)).toEqual(["current", "connected", "new", "old"]);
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
