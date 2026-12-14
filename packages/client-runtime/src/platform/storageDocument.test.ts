import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  RtcConnectionProfile,
  RtcConnectionRegistration,
  rtcConnectionId,
  SshConnectionProfile,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RtcConnectionTarget,
  SshConnectionTarget,
} from "../connection/model.ts";
import { makePullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  catalogRoutes,
  setRoutesInCatalog,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
} from "./storageDocument.ts";

const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocument);

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const decodeCatalogDocument = Schema.decodeUnknownSync(ConnectionCatalogDocument);
const encodeCatalogDocument = Schema.encodeSync(ConnectionCatalogDocument);
const encodeBearerTarget = Schema.encodeSync(BearerConnectionTarget);
const encodeBearerProfile = Schema.encodeSync(BearerConnectionProfile);

const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  connectionId: "bearer-1",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: ENVIRONMENT_ID,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});
const SECOND_TARGET = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  connectionId: "bearer-2",
});

describe("ConnectionCatalogDocument", () => {
  it.effect("persists explicit GitHub trust and forgets it when a connection is removed", () =>
    Effect.gen(function* () {
      let document = EMPTY_CONNECTION_CATALOG_DOCUMENT;
      const entry = { target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE), enabled: true };
      const storage = {
        read: Effect.sync(() => document.githubRoutingPermissions ?? []),
        write: (githubRoutingPermissions: NonNullable<typeof document.githubRoutingPermissions>) =>
          Effect.gen(function* () {
            document = yield* decodeConnectionCatalogDocument({
              ...document,
              githubRoutingPermissions,
            }).pipe(Effect.orDie);
          }),
      };
      const permissions = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* permissions.get(entry)).toBe("off");
      yield* permissions.set(entry, "read");
      const restarted = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* restarted.get(entry)).toBe("read");

      const changedEndpoint = {
        ...entry,
        profile: Option.some(
          new BearerConnectionProfile({
            ...BEARER_PROFILE,
            httpBaseUrl: "https://different.example.test",
          }),
        ),
      };
      expect(yield* restarted.get(changedEndpoint)).toBe("off");
      expect(
        yield* restarted.get({
          ...entry,
          profile: Option.some(
            new BearerConnectionProfile({
              ...BEARER_PROFILE,
              wsBaseUrl: "wss://different.example.test",
            }),
          ),
        }),
      ).toBe("off");
      expect(
        yield* restarted.get({ target: SECOND_TARGET, profile: Option.none(), enabled: true }),
      ).toBe("off");
      yield* restarted.set(entry, "read-write");
      expect(yield* restarted.get(entry)).toBe("read-write");
      yield* restarted.forget(ENVIRONMENT_ID);
      expect(yield* restarted.get(entry)).toBe("off");
      const afterRemoval = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* afterRemoval.get(entry)).toBe("off");

      yield* permissions.set(entry, "read");
      document = removeConnectionFromCatalog(document, ENVIRONMENT_ID);
      const afterCatalogRemoval = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* afterCatalogRemoval.get(entry)).toBe("off");
    }),
  );

  it.effect("requires explicit trust for primary, bearer, and SSH connections independently", () =>
    Effect.gen(function* () {
      const permissions = yield* makePullRequestRoutingPermissions({
        read: Effect.succeed([]),
        write: () => Effect.void,
      });
      const entries = [
        {
          target: new PrimaryConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Local",
            httpBaseUrl: "http://localhost:3000",
            wsBaseUrl: "ws://localhost:3000",
          }),
          profile: Option.none(),
          enabled: true,
        },
        { target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE), enabled: true },
        {
          enabled: true,
          target: new SshConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "SSH",
            connectionId: "ssh-1",
          }),
          profile: Option.some(
            new SshConnectionProfile({
              environmentId: ENVIRONMENT_ID,
              label: "SSH",
              connectionId: "ssh-1",
              target: { alias: "work", hostname: "work.example.test", username: "maria", port: 22 },
            }),
          ),
        },
      ];
      for (const entry of entries) {
        expect(yield* permissions.get(entry)).toBe("off");
        yield* permissions.set(entry, "read");
        expect(yield* permissions.get(entry)).toBe("read");
        yield* permissions.set(entry, "off");
        expect(yield* permissions.get(entry)).toBe("off");
      }
    }),
  );

  it("removes every catalog record owned by an explicit disconnect", () => {
    const registration = new BearerConnectionRegistration({
      target: BEARER_TARGET,
      profile: BEARER_PROFILE,
      credential: BEARER_CREDENTIAL,
    });
    const registered = registerConnectionInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, registration);

    const removed = removeConnectionFromCatalog(registered, ENVIRONMENT_ID);
    expect(removed).toEqual({
      ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
      removedEnvironmentIds: [ENVIRONMENT_ID],
    });
    expect(registerConnectionInCatalog(removed, registration).removedEnvironmentIds).toEqual([]);
  });

  it("decodes a document written before the disabled list existed", () => {
    const decoded = decodeCatalogDocument({
      schemaVersion: 1,
      targets: [],
      profiles: [],
      credentials: [],
      remoteDpopTokens: [],
    });

    expect(decoded.disabledEnvironmentIds).toEqual([]);
    expect(decoded.pinnedEnvironmentIds).toEqual([]);
  });

  it("saves an RTC route's pins without a credential, beside the environment's other routes", () => {
    const connectionId = rtcConnectionId(ENVIRONMENT_ID);
    const target = new RtcConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Remote",
      connectionId,
    });
    const profile = new RtcConnectionProfile({
      connectionId,
      environmentId: ENVIRONMENT_ID,
      label: "Remote",
      rtc: {
        nt: "https://ntfy.example.test",
        mailbox: `f10-in-test-${"M".repeat(22)}`,
        keys: { sig: "S".repeat(130), kem: "E".repeat(130) },
        clientKid: `rtc1:${"C".repeat(43)}`,
      },
    });
    const bearer = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const document = registerConnectionInCatalog(
      bearer,
      new RtcConnectionRegistration({ target, profile }),
      [BEARER_TARGET, target],
    );

    const decoded = decodeCatalogDocument(encodeCatalogDocument(document));
    expect(decoded).toEqual(document);
    expect(decoded.profiles).toEqual([BEARER_PROFILE, profile]);
    expect(decoded.credentials).toEqual(bearer.credentials);
    expect(setRoutesInCatalog(decoded, ENVIRONMENT_ID, [BEARER_TARGET]).profiles).toEqual([
      BEARER_PROFILE,
    ]);
  });

  it("decodes RTC pins saved with the key hash links used to carry", () => {
    const connectionId = rtcConnectionId(ENVIRONMENT_ID);
    const rtc = {
      nt: "https://ntfy.example.test",
      mailbox: `f10-in-test-${"M".repeat(22)}`,
      keys: { sig: "S".repeat(130), kem: "E".repeat(130) },
      clientKid: `rtc1:${"C".repeat(43)}`,
    };
    const profile = new RtcConnectionProfile({
      connectionId,
      environmentId: ENVIRONMENT_ID,
      label: "Remote",
      rtc,
    });
    const document = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new RtcConnectionRegistration({
        target: new RtcConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Remote",
          connectionId,
        }),
        profile,
      }),
    );
    const encoded = encodeCatalogDocument(document);
    const saved = {
      ...encoded,
      profiles: encoded.profiles.map((entry) =>
        entry._tag === "RtcConnectionProfile"
          ? { ...entry, rtc: { ...entry.rtc, kh: "K".repeat(43) } }
          : entry,
      ),
    };

    expect(decodeCatalogDocument(saved).profiles).toEqual([profile]);
  });

  it("drops T3 Connect records left by an older version", () => {
    const decoded = decodeCatalogDocument({
      schemaVersion: 1,
      targets: [
        { _tag: "RelayConnectionTarget", environmentId: "environment-2", label: "Old relay" },
        {
          _tag: "BearerConnectionTarget",
          environmentId: "environment-2",
          label: "Learned",
          connectionId: "learned-over-connect",
        },
        encodeBearerTarget(BEARER_TARGET),
      ],
      profiles: [
        {
          _tag: "BearerConnectionProfile",
          connectionId: "learned-over-connect",
          environmentId: "environment-2",
          label: "Learned",
          httpBaseUrl: "http://192.168.1.10:3773",
          wsBaseUrl: "ws://192.168.1.10:3773",
          learned: true,
          authorization: "t3-connect",
        },
        encodeBearerProfile(BEARER_PROFILE),
      ],
      credentials: [],
      remoteDpopTokens: [{ environmentId: "environment-2" }],
    });

    expect(decoded.targets).toEqual([BEARER_TARGET]);
    expect(decoded.profiles).toEqual([BEARER_PROFILE]);
  });

  it("pins saved and platform environments without touching records, and clears pin on removal", () => {
    const platformId = EnvironmentId.make("platform-1");
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    const pinned = setConnectionPinnedInCatalog(registered, ENVIRONMENT_ID, true);
    expect(pinned.pinnedEnvironmentIds).toEqual([ENVIRONMENT_ID]);
    expect(pinned.targets).toEqual(registered.targets);
    expect(pinned.credentials).toEqual(registered.credentials);
    expect(setConnectionPinnedInCatalog(pinned, ENVIRONMENT_ID, true)).toBe(pinned);

    const withPlatform = setConnectionPinnedInCatalog(pinned, platformId, true);
    expect(withPlatform.pinnedEnvironmentIds).toEqual([ENVIRONMENT_ID, platformId]);

    expect(
      setConnectionPinnedInCatalog(withPlatform, platformId, false).pinnedEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(
      registerConnectionInCatalog(
        pinned,
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: BEARER_CREDENTIAL,
        }),
      ).pinnedEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(removeConnectionFromCatalog(withPlatform, ENVIRONMENT_ID).pinnedEnvironmentIds).toEqual([
      platformId,
    ]);
  });

  it("switches a saved environment off and back on without touching its records", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    const disabled = setConnectionEnabledInCatalog(registered, ENVIRONMENT_ID, false);
    expect(disabled.disabledEnvironmentIds).toEqual([ENVIRONMENT_ID]);
    expect(disabled.targets).toEqual(registered.targets);
    expect(disabled.credentials).toEqual(registered.credentials);
    expect(
      setConnectionEnabledInCatalog(disabled, ENVIRONMENT_ID, false).disabledEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);

    expect(
      setConnectionEnabledInCatalog(disabled, ENVIRONMENT_ID, true).disabledEnvironmentIds,
    ).toEqual([]);
    expect(
      registerConnectionInCatalog(
        disabled,
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: BEARER_CREDENTIAL,
        }),
      ).disabledEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(removeConnectionFromCatalog(disabled, ENVIRONMENT_ID).disabledEnvironmentIds).toEqual(
      [],
    );
  });

  it("keeps every route of an environment and drops only a removed route's records", () => {
    const withBearer = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const withSecond = registerConnectionInCatalog(
      withBearer,
      new BearerConnectionRegistration({
        target: SECOND_TARGET,
        profile: new BearerConnectionProfile({
          ...BEARER_PROFILE,
          connectionId: SECOND_TARGET.connectionId,
          httpBaseUrl: "http://192.168.1.10:3773",
          wsBaseUrl: "ws://192.168.1.10:3773",
        }),
        credential: BEARER_CREDENTIAL,
      }),
      [BEARER_TARGET, SECOND_TARGET],
    );
    expect(catalogRoutes(withSecond, ENVIRONMENT_ID)).toEqual([BEARER_TARGET, SECOND_TARGET]);
    expect(withSecond.credentials).toHaveLength(2);

    const secondOnly = setRoutesInCatalog(withSecond, ENVIRONMENT_ID, [SECOND_TARGET]);
    expect(secondOnly.targets).toEqual([SECOND_TARGET]);
    expect(secondOnly.profiles.map((profile) => profile.connectionId)).toEqual(["bearer-2"]);
    expect(secondOnly.credentials).toHaveLength(1);
  });
});
