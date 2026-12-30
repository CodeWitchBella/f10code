import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../../src/connection/catalog.ts";
import { BearerConnectionTarget, type ConnectionBlockedError } from "../../src/connection/model.ts";
import { prepareBearerConnectionUpdate } from "../../src/connection/onboarding.ts";
import { expectStep } from "./Actors.ts";
import type { ClientStoryState, HostRef, StoryStep } from "./Runner.ts";

const requireEntry = Effect.fn("OnboardingStory.requireEntry")(function* (
  state: ClientStoryState,
  ref: HostRef,
) {
  const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(ref.environmentId);
  if (entry === undefined) throw new Error(`Environment '${ref.environmentId}' is not registered`);
  return entry;
});

const localBackendClaim = (ref: HostRef) => {
  const connectionId = `local:${ref.environmentId}`;
  const { httpBaseUrl } = ref.options;
  const shared = { environmentId: ref.environmentId, connectionId, label: ref.environmentId };
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget(shared),
    profile: new BearerConnectionProfile({
      ...shared,
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    }),
    credential: new BearerConnectionCredential({ token: "forged-token" }),
  });
};

export const Onboarding = {
  expectPairBlocked(
    ref: HostRef,
    options: {
      readonly host?: string;
      readonly pairingCode: string;
      readonly expectedEnvironmentId?: EnvironmentId;
      readonly reason: ConnectionBlockedError["reason"];
      readonly traceId?: string;
      readonly expectZeroTokenExchanges?: boolean;
    },
  ): StoryStep {
    return expectStep(`pairing ${ref.environmentId} blocked (${options.reason})`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          state.onboarding().registerPairing({
            host: options.host ?? ref.options.httpBaseUrl,
            pairingCode: options.pairingCode,
            ...(options.expectedEnvironmentId === undefined
              ? {}
              : { expectedEnvironmentId: options.expectedEnvironmentId }),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const fail = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        expect(fail?._tag).toBe("Fail");
        if (fail?._tag === "Fail") {
          expect(fail.error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: options.reason,
            ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
          });
        }
        if (options.expectZeroTokenExchanges === true) {
          expect(
            state.host(ref).httpRequests.filter((r) => r.pathname === "/oauth/token"),
          ).toHaveLength(0);
        }
      }),
    );
  },

  expectTokenExchangeRequest(
    ref: HostRef,
    expected: {
      readonly subjectToken: string;
      readonly omitScope?: boolean;
      readonly clientLabel?: string;
      readonly clientDeviceType?: string;
      readonly clientOs?: string;
    },
  ): StoryStep {
    return expectStep(`verify /oauth/token request on ${ref.environmentId}`, (state) => {
      const tokenReq = state.host(ref).httpRequests.find((r) => r.pathname === "/oauth/token");
      expect(tokenReq).toBeDefined();
      const form = new URLSearchParams(tokenReq?.body ?? "");
      expect(form.get("subject_token")).toBe(expected.subjectToken);
      if (expected.omitScope === true) expect(form.has("scope")).toBe(false);
      if (expected.clientLabel !== undefined)
        expect(form.get("client_label")).toBe(expected.clientLabel);
      if (expected.clientDeviceType !== undefined) {
        expect(form.get("client_device_type")).toBe(expected.clientDeviceType);
      }
      if (expected.clientOs !== undefined) expect(form.get("client_os")).toBe(expected.clientOs);
    });
  },

  expectBearerUrlUpdate(
    ref: HostRef,
    options: {
      readonly connectionId?: string;
      readonly httpBaseUrl: string;
      readonly expectedHttpBaseUrl: string;
      readonly expectedWsBaseUrl: string;
    },
  ): StoryStep {
    return expectStep(`prepareBearerConnectionUpdate normalizes ${options.httpBaseUrl}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const connectionId =
          options.connectionId ?? `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
        const cred = state.storage.credentials.get(connectionId);
        if (cred === undefined) throw new Error(`No credential found for '${connectionId}'`);
        const updated = yield* prepareBearerConnectionUpdate({
          input: { environmentId: ref.environmentId, httpBaseUrl: options.httpBaseUrl },
          entry: Option.some(entry),
          credential: Option.some(cred),
        });
        expect(updated.profile).toMatchObject({
          httpBaseUrl: options.expectedHttpBaseUrl,
          wsBaseUrl: options.expectedWsBaseUrl,
        });
        expect(updated.target.environmentId).toBe(ref.environmentId);
      }),
    );
  },

  /** Holds across addresses and restarts: the host records every request and socket. */
  expectNothingSent(ref: HostRef): StoryStep {
    return expectStep(`nothing was sent to ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      expect(host.httpRequests).toEqual([]);
      expect(host.sockets).toEqual([]);
    });
  },

  expectLocalBackendClaimRefused(ref: HostRef): StoryStep {
    return expectStep(`${ref.environmentId} may not register as a local backend`, (state) =>
      Effect.gen(function* () {
        const error = yield* state.registry().register(localBackendClaim(ref)).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      }),
    );
  },

  saveForgedLocalBackend(ref: HostRef): StoryStep {
    return expectStep(`storage gains a forged local backend ${ref.environmentId}`, (state) => {
      const { target, profile, credential } = localBackendClaim(ref);
      state.storage.targetsByEnv.set(ref.environmentId, [target]);
      state.storage.profiles.set(target.connectionId, profile);
      state.storage.credentials.set(target.connectionId, credential);
    });
  },

  expectNotRegistered(ref: HostRef): StoryStep {
    return expectStep(`${ref.environmentId} is not registered`, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        expect(entries.has(ref.environmentId)).toBe(false);
      }),
    );
  },

  expectUnreachable(ref: HostRef): StoryStep {
    return expectStep(`${ref.environmentId} counts as out of reach`, (state) =>
      Effect.gen(function* () {
        const { httpBaseUrl: host } = ref.options;
        expect(yield* state.onboarding().reaches({ host, environmentId: ref.environmentId })).toBe(
          false,
        );
      }),
    );
  },

  expectUrlUpdateBlocked(ref: HostRef, httpBaseUrl: string): StoryStep {
    return expectStep(`moving ${ref.environmentId} to ${httpBaseUrl} is blocked`, (state) =>
      Effect.gen(function* () {
        const before = yield* requireEntry(state, ref);
        const error = yield* state
          .onboarding()
          .updateBearer({ environmentId: ref.environmentId, httpBaseUrl })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(yield* requireEntry(state, ref)).toBe(before);
      }),
    );
  },

  expectServerUpdateNotRequired(ref: HostRef): StoryStep {
    return expectStep(`${ref.environmentId} needs no server update`, (state) =>
      Effect.gen(function* () {
        expect((yield* requireEntry(state, ref)).serverUpdateRequired).toBeUndefined();
      }),
    );
  },

  expectStorage(
    ref: HostRef,
    expected: {
      readonly routeCount?: number;
      readonly credential?: {
        readonly connectionId?: string;
        readonly tag: "DpopConnectionCredential" | "BearerConnectionCredential";
      };
      readonly someCredentialTag?: "DpopConnectionCredential" | "BearerConnectionCredential";
      readonly removedCleanly?: boolean;
    },
  ): StoryStep {
    return expectStep(`verify onboarding storage for ${ref.environmentId}`, (state) => {
      if (expected.routeCount !== undefined) {
        if (expected.routeCount === 0)
          expect(state.storage.targetsByEnv.has(ref.environmentId)).toBe(false);
        else
          expect(state.storage.targetsByEnv.get(ref.environmentId) ?? []).toHaveLength(
            expected.routeCount,
          );
      }
      if (expected.credential !== undefined) {
        const connectionId =
          expected.credential.connectionId ??
          `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
        expect(state.storage.credentials.get(connectionId)?._tag).toBe(expected.credential.tag);
      }
      if (expected.someCredentialTag !== undefined) {
        expect(
          Array.from(state.storage.credentials.values()).some(
            (c) => c._tag === expected.someCredentialTag,
          ),
        ).toBe(true);
      }
      if (expected.removedCleanly === true) {
        expect(state.storage.profiles.size).toBe(0);
        expect(state.storage.credentials.size).toBe(0);
      }
    });
  },
};
