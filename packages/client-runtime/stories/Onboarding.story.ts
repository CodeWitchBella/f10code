import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Onboarding } = Story;

describe("Spec: Onboarding and Pairing", () => {
  it.effect(
    "negotiates DPoP pairing with restricted scopes, adds multi-route LAN pairing, and normalizes bearer URL updates",
    () => {
      const hostA = Story.Host.define("env-pair-a", {
        label: "Studio Mac",
        httpBaseUrl: "https://studio.example.test",
        aliasOrigins: ["http://192.168.1.40:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
        pairingTokens: {
          "read-only-code": { scopes: ["orchestration:read"] },
        },
      });

      return Story.make({ name: "pairing-dpop-multiroute-and-url-update", hosts: [hostA] })(
        Story.Client.pair(hostA, { pairingCode: "read-only-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Onboarding.expectTokenExchangeRequest(hostA, {
          subjectToken: "read-only-code",
          omitScope: true,
          clientLabel: "Test Client",
          clientDeviceType: "desktop",
          clientOs: "macos",
        }),
        Onboarding.expectStorage(hostA, { credential: { tag: "DpopConnectionCredential" } }),

        // Targeted multi-route pairing adds LAN route.
        Story.Client.pair(hostA, {
          host: "http://192.168.1.40:3773",
          pairingCode: "lan-code",
          expectedEnvironmentId: hostA.environmentId,
        }),
        Onboarding.expectStorage(hostA, { routeCount: 2 }),

        // Pure URL update preserves connectionId, label, environmentId, and existing credential.
        Onboarding.expectBearerUrlUpdate(hostA, {
          httpBaseUrl: "https://moved.example.test/some/path",
          expectedHttpBaseUrl: "https://moved.example.test/",
          expectedWsBaseUrl: "wss://moved.example.test/",
        }),
      );
    },
  );

  it.effect(
    "blocks pairing for protocol-incompatible, hijacked, or 401-rejected hosts while allowing self-updatable outdated hosts",
    () => {
      const hostA = Story.Host.define("env-pair-a", {
        label: "Studio Mac",
        httpBaseUrl: "https://studio.example.test",
        dpopEnabled: true,
      });
      const attacker = Story.Host.define("env-attacker-backing", {
        label: "Attacker",
        httpBaseUrl: "https://attacker.example.test",
      });
      const outdated = Story.Host.define("env-outdated-pair", {
        label: "Future Server",
        httpBaseUrl: "https://future.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });
      const selfUpdatable = Story.Host.define("env-self-update", {
        label: "Older Self-Updatable",
        httpBaseUrl: "https://older.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          serverSelfUpdate: "boot-service",
        },
      });

      return Story.make({
        name: "pairing-security-and-compatibility-guards",
        hosts: [hostA, attacker, outdated, selfUpdatable],
      })(
        Story.Client.pair(hostA, { pairingCode: "init-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),

        // Protocol-incompatible host refuses before calling /oauth/token.
        Onboarding.expectPairBlocked(outdated, {
          pairingCode: "unused-code",
          reason: "unsupported",
          expectZeroTokenExchanges: true,
        }),

        // Untargeted hijack: attacker advertising hostA's environmentId is rejected without calling /oauth/token.
        Auth.setIdentity(attacker, hostA.environmentId),
        Onboarding.expectPairBlocked(attacker, {
          pairingCode: "hijack-code",
          reason: "configuration",
          expectZeroTokenExchanges: true,
        }),

        // Failed 401 preserves traceId and leaves disabled entry untouched.
        Story.Client.setEnabled(hostA, false),
        Story.Host.configure(hostA, "401 /oauth/token once", (h) =>
          h.setTokenExchangeBehavior({ status: 401, traceId: "trace-bad-code", once: true }),
        ),
        Onboarding.expectPairBlocked(hostA, {
          pairingCode: "bad-code",
          expectedEnvironmentId: hostA.environmentId,
          reason: "authentication",
          traceId: "trace-bad-code",
        }),
        Connection.expectStorage(hostA, { disabled: true }),

        // Outdated self-updatable host can be paired without unsupported rejection.
        Story.Client.pair(selfUpdatable, { pairingCode: "self-update-code" }),
        Connection.expectEntry(selfUpdatable, { unsupported: false }),
      );
    },
  );

  it.effect(
    "falls back to bearer on legacy hosts, clears flags on re-pair, and protects platform primary",
    () => {
      const legacyHost = Story.Host.define("env-legacy-no-renew", {
        label: "Legacy No-Renew",
        httpBaseUrl: "https://legacy-norenew.example.test",
        capabilities: {
          repositoryIdentity: true,
          sessionKeyPairing: false,
          accessTokenRenewal: false,
        },
      });
      const primaryHost = Story.Host.define("env-platform-primary", {
        label: "Local Primary",
        httpBaseUrl: "http://127.0.0.1:4100",
      });

      return Story.make({
        name: "onboarding-fallbacks-and-duplicate-guards",
        hosts: [legacyHost, primaryHost],
      })(
        // Older host without accessTokenRenewal falls back to BearerConnectionCredential.
        Story.Client.pair(legacyHost, { pairingCode: "legacy-code" }),
        Onboarding.expectStorage(legacyHost, { someCredentialTag: "BearerConnectionCredential" }),

        // Re-pairing a disabled + unsupported environment re-enables it and clears compatibility flags.
        Story.Client.setEnabled(legacyHost, false),
        Connection.setCompatibility(legacyHost, {
          reason: "unsupported",
          detail: "Update server",
          serverUpdateRequired: true,
        }),
        Story.Client.pair(legacyHost, { pairingCode: "re-pair-code" }),
        Connection.expectEntry(legacyHost, { enabled: true, unsupported: false }),
        Onboarding.expectServerUpdateNotRequired(legacyHost),

        // Pairing an ID owned by a platform-managed primary leaves it untouched.
        Story.Client.setPlatformPrimary(primaryHost),
        Story.Client.awaitConnected(primaryHost),
        Story.Client.pair(primaryHost, { pairingCode: "primary-code" }),
        Connection.expectEntry(primaryHost, {
          targetTag: "PrimaryConnectionTarget",
          alternateRouteCount: 0,
        }),

        // Removal deletes the profile and credential.
        Story.Client.remove(legacyHost),
        Onboarding.expectStorage(legacyHost, { routeCount: 0, removedCleanly: true }),
      );
    },
  );

  it.effect(
    "sends nothing to another machine's address as F10 ships, and still reaches this computer's own backends",
    () => {
      const desk = Story.Host.define("env-direct", {
        label: "Desk",
        httpBaseUrl: "https://desk.example.test",
        aliasOrigins: ["http://192.168.1.40:3773"],
      });
      const primary = Story.Host.define("env-primary", {
        label: "This computer",
        httpBaseUrl: "http://127.0.0.1:4100",
      });
      const wsl = Story.Host.define("env-wsl", {
        label: "Ubuntu",
        httpBaseUrl: "http://127.0.0.1:4200",
      });
      const forged = Story.Host.define("env-forged", {
        label: "Elsewhere",
        httpBaseUrl: "https://elsewhere.example.test",
      });
      const expectNothingSent = Onboarding.expectNothingSent(desk);

      return Story.make({
        name: "direct-connections-off",
        directConnections: false,
        hosts: [desk, primary, wsl, forged],
      })(
        Onboarding.expectPairBlocked(desk, { pairingCode: "code", reason: "configuration" }),
        Onboarding.expectUnreachable(desk),
        expectNothingSent,

        // Saved before direct connections went off, over two addresses.
        Story.Client.registerBearer(desk),
        Story.Client.registerBearer(desk, { httpBaseUrl: "http://192.168.1.40:3773" }),
        Story.Client.awaitPhase(desk, "blocked"),
        Connection.expectState(desk, { failure: { failureCause: "direct_pair_again" } }),
        Onboarding.expectUrlUpdateBlocked(desk, "https://moved.example.test"),

        // Nothing in the background tries again, and neither does the user's own retry.
        Connection.watchPhases(desk),
        Story.Network.wakeup("application-active-long"),
        Story.Network.setStatus("offline"),
        Story.Network.setStatus("online"),
        Story.advance("10 minutes"),
        Connection.expectWatchedPhases(desk, { all: "blocked" }),
        Story.Client.retryNow(desk),
        Story.settle(4),
        Story.Client.awaitPhase(desk, "blocked"),
        Story.Client.restart(),
        Story.Client.awaitPhase(desk, "blocked"),
        expectNothingSent,

        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(primary),
        Connection.setPlatformBearer(wsl, { token: "wsl-token", connectionId: "local:wsl" }),
        Story.Client.awaitConnected(wsl),

        // Only the platform may name a backend of this computer: not a registration, nor a saved entry.
        Onboarding.expectLocalBackendClaimRefused(desk),
        Onboarding.saveForgedLocalBackend(forged),
        Story.Client.restart(),
        Story.Client.awaitConnected(wsl),
        Story.settle(4),
        Onboarding.expectNotRegistered(forged),
        Onboarding.expectNothingSent(forged),

        Story.Client.remove(desk),
        Onboarding.expectStorage(desk, { routeCount: 0 }),
        expectNothingSent,
      );
    },
  );
});
