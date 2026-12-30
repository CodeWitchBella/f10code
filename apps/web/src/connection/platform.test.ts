import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import {
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  isRejectedSecondaryBootstrap,
  nextRejectedSecondaryBootstrap,
  resolveDesktopPrimaryBearerToken,
  secondaryRegistrationsToRetainAfterTopologyRead,
} from "./platform.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", primary: null, secondaries: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});

describe("desktop primary bearer refresh", () => {
  const PRIMARY_BOOTSTRAP: DesktopEnvironmentBootstrap = {
    id: PRIMARY_LOCAL_ENVIRONMENT_ID,
    label: "Local",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
    bootstrapToken: "desktop-bootstrap-token",
  };

  function installDesktopWindow(
    getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[],
    getLocalEnvironmentBearerToken: DesktopBridge["getLocalEnvironmentBearerToken"] = async () =>
      "desktop-bearer-token",
  ) {
    vi.stubGlobal("window", {
      location: { origin: "t3code://app", href: "t3code://app/" },
      desktopBridge: {
        getLocalEnvironmentEnabled: () => true,
        getLocalEnvironmentBootstraps,
        getLocalEnvironmentBearerToken,
      } as unknown as DesktopBridge,
    });
  }

  function installStalledSessionFetch() {
    const requestSignal = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        if (signal) requestSignal.resolve(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );
    installDesktopWindow(() => [PRIMARY_BOOTSTRAP]);
    return requestSignal.promise;
  }

  it.effect("replaces a revoked bearer token before connecting", () =>
    Effect.gen(function* () {
      let currentToken = "desktop-bearer-token-1";
      const getBearerToken = vi.fn(async (rejectedToken?: string) => {
        if (rejectedToken === currentToken) currentToken = "desktop-bearer-token-2";
        return currentToken;
      });
      installDesktopWindow(() => [PRIMARY_BOOTSTRAP], getBearerToken);
      const sessionChecks: Array<{ authorization: string | null; authenticated: boolean }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const authorization = new Headers(init?.headers).get("authorization");
          const authenticated = authorization === "Bearer desktop-bearer-token-2";
          sessionChecks.push({ authorization, authenticated });
          return Response.json({
            authenticated,
            auth: {
              policy: "desktop-managed-local",
              bootstrapMethods: ["desktop-bootstrap"],
              sessionMethods: ["bearer-access-token"],
              sessionCookieName: "t3_session",
            },
          });
        }),
      );

      expect(yield* resolveDesktopPrimaryBearerToken()).toEqual(
        Option.some("desktop-bearer-token-2"),
      );
      expect(getBearerToken.mock.calls.filter(([rejected]) => rejected !== undefined)).toEqual([
        ["desktop-bearer-token-1"],
      ]);
      expect(sessionChecks).toEqual([
        { authorization: "Bearer desktop-bearer-token-1", authenticated: false },
        { authorization: "Bearer desktop-bearer-token-2", authenticated: true },
      ]);
    }),
  );

  it.effect(
    "returns the bearer token when the session check dies, and checks again next time",
    () =>
      Effect.gen(function* () {
        const fetchMock = vi.fn(async () => Promise.reject(new TypeError("Failed to fetch")));
        vi.stubGlobal("fetch", fetchMock);
        let bootstraps: readonly DesktopEnvironmentBootstrap[] = [];
        installDesktopWindow(() => bootstraps);

        expect(yield* resolveDesktopPrimaryBearerToken()).toEqual(
          Option.some("desktop-bearer-token"),
        );
        expect(fetchMock).not.toHaveBeenCalled();

        bootstraps = [PRIMARY_BOOTSTRAP];
        expect(yield* resolveDesktopPrimaryBearerToken()).toEqual(
          Option.some("desktop-bearer-token"),
        );
        expect(fetchMock).toHaveBeenCalled();
      }),
  );

  it.effect(
    "aborts a stalled session check after 3 seconds and still returns the bearer token",
    () =>
      Effect.gen(function* () {
        const requestSignal = installStalledSessionFetch();
        const pending = yield* Effect.forkChild(resolveDesktopPrimaryBearerToken(), {
          startImmediately: true,
        });
        const signal = yield* Effect.promise(() => requestSignal);
        expect(signal.aborted).toBe(false);

        yield* TestClock.adjust(Duration.seconds(3));
        const token = yield* Fiber.join(pending);

        expect(signal.aborted).toBe(true);
        expect(token).toEqual(Option.some("desktop-bearer-token"));
      }),
  );

  it.effect("aborts an in-flight session check when the reconnect fiber is interrupted", () =>
    Effect.gen(function* () {
      const requestSignal = installStalledSessionFetch();
      const pending = yield* Effect.forkChild(resolveDesktopPrimaryBearerToken(), {
        startImmediately: true,
      });
      const signal = yield* Effect.promise(() => requestSignal);
      expect(signal.aborted).toBe(false);

      yield* Fiber.interrupt(pending);

      expect(signal.aborted).toBe(true);
    }),
  );
});
