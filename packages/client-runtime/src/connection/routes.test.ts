import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { mSource } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  BearerConnectionProfile,
  SshConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { DIRECT_CONNECTIONS } from "./directConnections.ts";
import { pullRequestRoutingConnectionKey } from "./pullRequestRoutingPermissions.ts";
import {
  BearerConnectionTarget,
  preparedHostname,
  PrimaryConnectionTarget,
  RtcConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  credentialConnectionId,
  insertRoute,
  entryWithRoutes,
  mergeLearnedRoutes,
  isDirectUploadConnection,
  routeKeepsItsHost,
  routesAfterRemoving,
  sendsTokenInClear,
  upsertRoute,
  usableRoutes,
} from "./routes.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const LAN = direct("lan", "http://192.168.1.10:3773/");
const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const PUBLIC = direct("public", "https://desk.example.com/");

function learned(id: string, httpBaseUrl: string): ConnectionRoute {
  const route = direct(id, httpBaseUrl);
  const profile = Option.getOrThrow(route.profile) as BearerConnectionProfile;
  return {
    target: route.target,
    profile: Option.some(new BearerConnectionProfile({ ...profile, learned: true })),
  };
}

describe("connection routes", () => {
  it("knows which addresses reach the same machine on every network", () => {
    const tailnetIp = direct("ts-ip", "http://100.101.102.103:3773/");
    const profile = Option.getOrThrow(tailnetIp.profile) as BearerConnectionProfile;
    const marked = {
      target: tailnetIp.target,
      profile: Option.some(new BearerConnectionProfile({ ...profile, network: "tailscale" })),
    };
    expect(routeKeepsItsHost(PUBLIC)).toBe(true);
    expect(routeKeepsItsHost(direct("ts-tls", "https://desk.tail1234.ts.net/"))).toBe(true);
    expect(routeKeepsItsHost(direct("lo", "http://127.0.0.1:3773/"))).toBe(true);
    // With Tailscale down, a plain http tailnet address can reach another host:
    // carrier networks use 100.64.0.0/10 too, and nothing proves who answers.
    expect(routeKeepsItsHost(direct("ts", "http://desk.tail1234.ts.net:3773/"))).toBe(false);
    expect(routeKeepsItsHost(marked)).toBe(false);
    expect(routeKeepsItsHost(tailnetIp)).toBe(false);
    expect(routeKeepsItsHost(LAN)).toBe(false);
    expect(routeKeepsItsHost(direct("http", "http://desk.example.com/"))).toBe(false);
  });

  it("takes large uploads only on loopback and Tailscale routes it reaches itself", () => {
    const connection = (route: ConnectionRoute, httpBaseUrl: string) => ({
      target: route.target,
      httpBaseUrl,
    });
    const direct = (httpBaseUrl: string) => isDirectUploadConnection(connection(LAN, httpBaseUrl));
    expect(direct("http://127.0.0.1:3773/")).toBe(true);
    expect(direct("https://desk.tail1234.ts.net/")).toBe(true);
    expect(direct("http://100.101.102.103:3773/")).toBe(true);
    expect(direct("http://192.168.1.10:3773/")).toBe(false);
    expect(direct("https://desk.example.com/")).toBe(false);
    // A short MagicDNS name also resolves on a LAN, so only the server's view of the peer counts.
    expect(direct("http://desk:3773/")).toBe(false);
    expect(isDirectUploadConnection(connection(LAN, "http://desk:3773/"), true)).toBe(true);
    expect(isDirectUploadConnection(null)).toBe(false);
  });

  it("shows the desktop's own environment behind its gateway as this device", () => {
    const own = (gateway: boolean) => ({
      target: new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl: "https://rtc.invalid/",
        wsBaseUrl: "wss://rtc.invalid/",
        gateway,
      }),
      profile: Option.none(),
    });
    expect(connectionRouteKind(own(true))).toBe("loopback");
    expect(connectionRouteKind(own(false))).toBe("public");
  });

  it("never reads an RTC route's base URL as the environment's address", () => {
    // The base is the app's own Service Worker prefix, here on a loopback web app.
    const rtc = {
      target: new RtcConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        connectionId: "rtc",
      }),
      httpBaseUrl: "http://localhost:5733/__f10/env/environment-1/",
    };
    expect(preparedHostname(rtc)).toBeNull();
    expect(preparedHostname({ target: LAN.target, httpBaseUrl: "http://192.168.1.10:3773/" })).toBe(
      "192.168.1.10",
    );
    // The channel ends at the environment, which grants channel uploads the direct cap.
    expect(isDirectUploadConnection(rtc)).toBe(true);
  });

  it("translates the Tailscale HTTPS label", () => {
    const resolve: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    expect(connectionRouteLabelText(TAILNET, resolve)).toBe("[Tailscale HTTPS]");
    expect(
      connectionRouteLabelText(direct("ts", "http://desk.tail1234.ts.net:3773/"), resolve),
    ).toBe("Tailscale");
  });

  it("places a new route after faster kinds", () => {
    expect(insertRoute([PUBLIC], LAN)).toEqual([LAN, PUBLIC]);
    expect(insertRoute([LAN, PUBLIC], TAILNET)).toEqual([LAN, TAILNET, PUBLIC]);
    expect(insertRoute([TAILNET], LAN)).toEqual([LAN, TAILNET]);
    expect(insertRoute([LAN, TAILNET], PUBLIC)).toEqual([LAN, TAILNET, PUBLIC]);
    const nas = direct("nas", "http://nas.lan:3773/");
    expect(insertRoute([TAILNET], nas)).toEqual([nas, TAILNET]);
  });

  it("puts a newly paired route ahead of saved routes of the same kind", () => {
    const pasted = direct("lan-2", "http://192.168.1.11:3773/");
    expect(upsertRoute([LAN, TAILNET], pasted)).toEqual([pasted, LAN, TAILNET]);
  });
});

describe("learned routes", () => {
  const lanOnly: ConnectionCatalogEntry = {
    target: LAN.target,
    profile: LAN.profile,
    enabled: true,
  };
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;
  const profileOf = (route: ConnectionRoute) => Option.getOrThrow(route.profile);

  it("replaces a learned address when the server reports a new one", () => {
    const first = mergeLearnedRoutes({
      entry: lanOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
    })!;
    const moved = mergeLearnedRoutes({
      entry: entryWithRoutes(lanOnly, first),
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://laptop.tail1234.ts.net/" }],
      allowInsecure: true,
    });
    expect(ids(moved)).toEqual([
      "lan",
      `learned:${ENVIRONMENT_ID}:https://laptop.tail1234.ts.net@lan`,
    ]);
  });

  it("leaves user routes alone and does not learn an address already saved", () => {
    const entry = entryWithRoutes(lanOnly, [LAN, TAILNET]);
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: TAILNET,
        reported: [{ httpBaseUrl: "http://192.168.1.10:3773" }],
        allowInsecure: true,
      }),
    ).toBeNull();
    expect(
      mergeLearnedRoutes({ entry, activeRoute: TAILNET, reported: [], allowInsecure: true }),
    ).toBeNull();
  });

  it("borrows the paired token when learned over a bearer route", () => {
    const routes = mergeLearnedRoutes({
      entry: lanOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
    })!;
    const learned = routes.find((route) => connectionRouteKind(route) === "tailnet")!;
    expect(profileOf(learned)).toMatchObject({ learned: true });
    expect(credentialConnectionId(connectionRouteId(learned.target))).toBe("lan");
  });

  it("keeps a token paired over HTTPS off plain HTTP addresses outside the tailnet", () => {
    const entry = entryWithRoutes(lanOnly, [PUBLIC]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: PUBLIC,
      reported: [
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        { kind: "tailnet", httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual([
      `learned:${ENVIRONMENT_ID}:http://100.101.102.103:3773@public`,
      `learned:${ENVIRONMENT_ID}:https://desk.tail1234.ts.net@public`,
      "public",
    ]);
  });

  it("leaves an old SSH tunnel out unless it is the only route", () => {
    const base = { connectionId: "ssh", environmentId: ENVIRONMENT_ID, label: "Desk" };
    const ssh: ConnectionRoute = {
      target: new SshConnectionTarget(base),
      profile: Option.some(
        new SshConnectionProfile({
          ...base,
          target: { alias: "desk", hostname: "desk", username: null, port: null },
        }),
      ),
    };
    expect(ids(usableRoutes(entryWithRoutes(lanOnly, [ssh, LAN]), true))).toEqual(["lan"]);
    expect(ids(usableRoutes(entryWithRoutes(lanOnly, [ssh]), true))).toEqual(["ssh"]);
  });

  it("ships with direct routes off, beside an encrypted one and this desktop's own backends", () => {
    const connectionId = "rtc:environment-1";
    const rtc: ConnectionRoute = {
      target: new RtcConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        connectionId,
      }),
      profile: Option.none(),
    };
    const wsl = direct("local:wsl", "http://127.0.0.1:4200/");
    expect(DIRECT_CONNECTIONS).toBe(false);
    expect(ids(usableRoutes(entryWithRoutes(lanOnly, [LAN, TAILNET, rtc])))).toEqual([
      connectionId,
    ]);
    expect(ids(usableRoutes(entryWithRoutes(lanOnly, [LAN])))).toEqual(["lan"]);
    expect(ids(usableRoutes(entryWithRoutes(lanOnly, [wsl, LAN])))).toEqual(["local:wsl"]);
  });

  it("drops a stale plain HTTP route borrowing an HTTPS-paired token", () => {
    const lanOrigin = "http://10.0.0.42:3773";
    const stale = learned(`learned:${ENVIRONMENT_ID}:${lanOrigin}@public`, `${lanOrigin}/`);
    const entry = entryWithRoutes(lanOnly, [stale, PUBLIC, TAILNET]);
    expect(sendsTokenInClear([stale, PUBLIC, TAILNET], stale)).toBe(true);
    expect(ids(usableRoutes(entry))).toEqual(["public", "tailnet"]);
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: PUBLIC,
      reported: [{ kind: "lan", httpBaseUrl: `${lanOrigin}/` }],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual(["public", "tailnet"]);
  });

  it("learns plain HTTP LAN addresses over a token paired over plain HTTP", () => {
    const routes = mergeLearnedRoutes({
      entry: lanOnly,
      activeRoute: LAN,
      reported: [{ kind: "lan", httpBaseUrl: "http://10.0.0.42:3773/" }],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual(["lan", `learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773@lan`]);
  });

  it("skips plain HTTP from an HTTPS page and never learns loopback", () => {
    expect(
      mergeLearnedRoutes({
        entry: lanOnly,
        activeRoute: LAN,
        reported: [
          { httpBaseUrl: "http://10.0.0.42:3773/" },
          { httpBaseUrl: "http://127.0.0.1:3773/" },
        ],
        allowInsecure: false,
      }),
    ).toBeNull();
  });

  it("removes learned routes along with the route whose credential they borrow", () => {
    const paired = entryWithRoutes(lanOnly, [LAN, PUBLIC]);
    const overLan = mergeLearnedRoutes({
      entry: paired,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
    })!;
    expect(ids(routesAfterRemoving(overLan, "lan"))).toEqual(["public"]);
    expect(ids(routesAfterRemoving(overLan, "public"))).toHaveLength(2);
  });

  it("keeps pull request routing trust when a route is learned", () => {
    const learned = mergeLearnedRoutes({
      entry: lanOnly,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
    })!;
    expect(pullRequestRoutingConnectionKey(entryWithRoutes(lanOnly, learned))).toBe(
      pullRequestRoutingConnectionKey(lanOnly),
    );
  });
});
