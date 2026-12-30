import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionRoute } from "./connection/catalog.ts";
import { BearerConnectionTarget, RtcConnectionTarget } from "./connection/model.ts";
import {
  connectedPairingEndpoints,
  pairingShareOptions,
  resolveCurrentOriginPairingUrl,
  selectPairingShareOption,
  togglePairingScopeSelection,
} from "./environmentAccess.ts";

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
    ["f10code://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://127.0.0.2:3773/settings", null],
    ["http://[::ffff:127.0.0.1]:3773/settings", null],
    ["http://0.0.0.0:3773/settings", null],
    ["http://[::]:3773/settings", null],
    ["http://[::ffff:0.0.0.0]:3773/settings", null],
    ["http://t3.localhost:3773/settings/connections", null],
    ["http://t3.localhost.:3773/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectPairingShareOption", () => {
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
    expect(selectPairingShareOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("connectedPairingEndpoints", () => {
  const environmentId = EnvironmentId.make("env");
  const bearer = (httpBaseUrl: string, learned = false): ConnectionRoute => ({
    target: new BearerConnectionTarget({
      environmentId,
      label: "Host",
      connectionId: `bearer:${httpBaseUrl}`,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: `bearer:${httpBaseUrl}`,
        environmentId,
        label: "Host",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace("http", "ws"),
        ...(learned ? { learned: true } : {}),
      }),
    ),
  });
  const share = (
    input: Parameters<typeof connectedPairingEndpoints>[0],
    directConnections: boolean | undefined = true,
  ) =>
    pairingShareOptions({
      endpoints: connectedPairingEndpoints(input, undefined, directConnections),
      credential: "CODE",
      hostedAppUrl: "https://app.t3.codes",
    }).map(({ url }) => url);

  it("offers the address in use first, then each other address once", () => {
    const saved = bearer("http://192.168.1.5:3773/");
    expect(
      share({
        entry: {
          ...saved,
          enabled: true,
          alternateRoutes: [bearer("http://10.9.9.9:3773/", true)],
        },
        directEndpoints: [
          { kind: "lan", httpBaseUrl: "http://192.168.1.5:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.80.1.2:3773/" },
        ],
        prepared: { target: saved.target, httpBaseUrl: "https://host.example/" },
      }),
    ).toEqual([
      "https://host.example/pair#token=CODE",
      "http://192.168.1.5:3773/pair#token=CODE",
      "http://100.80.1.2:3773/pair#token=CODE",
    ]);
  });

  it("offers nothing when the environment is only known by a loopback address", () => {
    const saved = bearer("http://127.0.0.1:3773/");
    expect(
      share({
        entry: { ...saved, enabled: true },
        directEndpoints: undefined,
        prepared: { target: saved.target, httpBaseUrl: "http://127.0.0.1:3773/" },
      }),
    ).toEqual([]);
  });

  it("offers no direct link for a gateway's environment, or while direct connections are off", () => {
    const saved = bearer("http://192.168.1.5:3773/");
    const directEndpoints = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.5:3773/" }];
    const target = new RtcConnectionTarget({ environmentId, label: "Host", connectionId: "rtc" });
    const input = { entry: { ...saved, enabled: true }, directEndpoints, prepared: null };
    expect(share(input)).toHaveLength(1);
    expect(share({ ...input, prepared: { target, httpBaseUrl: "https://rtc.invalid/" } })).toEqual(
      [],
    );
    expect(share({ ...input, entry: { ...input.entry, target } })).toEqual([]);
    expect(share(input, false)).toEqual([]);
  });
});
