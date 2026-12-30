import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { RTC_AUTH_CHANNEL_LABEL } from "@t3tools/contracts/rtcAuth";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeRtcAuthChannelClient, makeRtcAuthLink } from "./authClient.ts";
import type { RtcPeer } from "./peer.ts";

function makeChannel(readyState = "open") {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const sent: Array<string> = [];
  const emit = (type: string, event?: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  const channel = {
    readyState,
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: (data: string | Uint8Array) => {
      sent.push(String(data));
    },
    close: () => {
      channel.readyState = "closed";
      emit("close");
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  return {
    channel: channel as DataChannelLike,
    requests: () =>
      sent.map((text) => JSON.parse(text) as { id: number; op: string; args: object }),
    reply: (message: object) => emit("message", { data: JSON.stringify({ v: 1, ...message }) }),
    open: () => {
      channel.readyState = "open";
      emit("open");
    },
    emit,
  };
}

const STATUS = {
  enabled: true,
  configured: true,
  subscription: "live",
  mailboxes: 2,
  liveChannels: 1,
  fence: "full",
  warnings: ["update_failed"],
  gatewayVersion: "0.1.0",
};

const SETTINGS = {
  remoteEnabled: true,
  ntfyUrl: "https://ntfy.test",
  ntfyTokenSet: true,
  topicPrefix: "desk",
  topicPrefixLocked: true,
  webAppUrl: "",
  stunUrl: "stun:stun.test:3478",
  hooksListen: "",
};

describe("RtcAuthClient", () => {
  it.effect("matches responses to requests by id and decodes each op's result", () =>
    Effect.gen(function* () {
      const fake = makeChannel();
      const client = makeRtcAuthChannelClient(fake.channel);
      const pairing = yield* client
        .request("pairing.create", { label: "Phone", ttlMinutes: 30 })
        .pipe(Effect.forkChild);
      const settings = yield* client.request("settings.get", {}).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const [first, second] = fake.requests();
      expect(first).toEqual({
        v: 1,
        id: 1,
        op: "pairing.create",
        args: { label: "Phone", ttlMinutes: 30 },
      });
      expect(second).toMatchObject({ id: 2, op: "settings.get" });

      fake.reply({ id: 2, ok: true, result: SETTINGS });
      fake.reply({
        id: 1,
        ok: true,
        result: {
          pairingLinkId: "link-1",
          url: "https://app.test/pair#x",
          expiresAt: "2026-12-19T12:00:00.000Z",
        },
      });
      expect(yield* Fiber.join(settings)).toEqual(SETTINGS);
      const link = yield* Fiber.join(pairing);
      expect(link.pairingLinkId).toBe("link-1");
      expect(DateTime.formatIso(link.expiresAt)).toBe("2026-12-19T12:00:00.000Z");
    }),
  );

  it.effect("surfaces the gateway's error and keeps the channel", () =>
    Effect.gen(function* () {
      const fake = makeChannel();
      const client = makeRtcAuthChannelClient(fake.channel);
      const update = yield* client
        .request("settings.update", { topicPrefix: "other" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      fake.reply({ id: 1, ok: false, error: { code: "prefix_locked", detail: "devices" } });
      expect(yield* Fiber.join(update)).toMatchObject({
        _tag: "RtcAuthRequestError",
        op: "settings.update",
        code: "prefix_locked",
        detail: "devices",
      });

      const revoke = yield* client.request("device.revokeOthers", {}).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      fake.reply({ id: 2, ok: true, result: { revokedCount: 3 } });
      expect(yield* Fiber.join(revoke)).toEqual({ revokedCount: 3 });
    }),
  );

  it.effect("sends once the channel opens, and fails what is pending when it closes", () =>
    Effect.gen(function* () {
      const fake = makeChannel("connecting");
      const client = makeRtcAuthChannelClient(fake.channel);
      const test = yield* client.request("settings.test", {}).pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      expect(fake.requests()).toEqual([]);
      fake.open();
      expect(fake.requests()).toMatchObject([{ id: 1, op: "settings.test" }]);

      fake.channel.close();
      expect(yield* Fiber.join(test)).toMatchObject({
        _tag: "RtcAuthUnavailable",
        reason: "closed",
      });
      expect(yield* client.request("settings.get", {}).pipe(Effect.flip)).toMatchObject({
        _tag: "RtcAuthUnavailable",
        reason: "closed",
      });
    }),
  );

  it.effect("never sends a request given up on while the channel was opening", () =>
    Effect.gen(function* () {
      const fake = makeChannel("connecting");
      const client = makeRtcAuthChannelClient(fake.channel);
      const revoke = yield* client
        .request("device.revokeOthers", {})
        .pipe(Effect.flip, Effect.forkChild);
      const subscription = yield* client
        .subscribe("status.subscribe")
        .pipe(Stream.runDrain, Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(revoke)).toMatchObject({ reason: "timeout" });
      // A subscription's result is due in time too; its events are not.
      expect(yield* Fiber.join(subscription)).toMatchObject({ reason: "timeout" });

      const settings = yield* client.request("settings.get", {}).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      fake.open();
      expect(fake.requests()).toMatchObject([{ id: 3, op: "settings.get" }]);
      fake.reply({ id: 3, ok: true, result: SETTINGS });
      expect(yield* Fiber.join(settings)).toEqual(SETTINGS);
    }),
  );

  it.effect("reads what a newer gateway adds without closing the channel", () =>
    Effect.gen(function* () {
      const fake = makeChannel();
      const client = makeRtcAuthChannelClient(fake.channel);
      const failed = yield* client
        .request("pairing.revoke", { pairingLinkId: "link-1" })
        .pipe(Effect.flip, Effect.forkChild);
      const updates = yield* client
        .subscribe("status.subscribe")
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      fake.reply({ id: 1, ok: false, error: { code: "rate_limited_v2", detail: "later" } });
      expect(yield* Fiber.join(failed)).toMatchObject({
        _tag: "RtcAuthRequestError",
        code: "unavailable",
        detail: "later",
      });
      fake.reply({ id: 2, ok: true, result: { ...STATUS, fence: "microvm" } });
      fake.reply({ ev: "devices", seq: 1, payload: {} });
      fake.reply({ ev: "status", seq: 2, payload: STATUS });
      const [initial, event] = yield* Fiber.join(updates);
      expect(initial).toMatchObject({ value: { fence: "unknown" } });
      expect(event).toMatchObject({ seq: 2, value: { fence: "full" } });
      expect(fake.channel.readyState).toBe("open");
    }),
  );

  it.effect("refuses args the op doesn't take, without sending them", () =>
    Effect.gen(function* () {
      const fake = makeChannel();
      const client = makeRtcAuthChannelClient(fake.channel);
      const rename = (label: string) =>
        client
          .request("device.rename", { sessionId: AuthSessionId.make("session-1"), label })
          .pipe(Effect.flip);
      // Too long, and a right-to-left override that would let one label pass for another.
      for (const label of ["x".repeat(81), "Phone\u202Epotksed"]) {
        expect(yield* rename(label)).toMatchObject({
          _tag: "RtcAuthRequestError",
          code: "invalid",
        });
      }
      expect(
        yield* client.request("pairing.create", { ttlMinutes: 7 * 24 * 60 + 1 }).pipe(Effect.flip),
      ).toMatchObject({ code: "invalid" });
      expect(
        yield* client.request("settings.update", { hooksListen: "0.0.0.0" }).pipe(Effect.flip),
      ).toMatchObject({ code: "invalid" });
      expect(fake.requests()).toEqual([]);
    }),
  );

  it.effect("closes the channel on a message it can't read", () =>
    Effect.gen(function* () {
      const fake = makeChannel();
      const client = makeRtcAuthChannelClient(fake.channel);
      const pending = yield* client.request("settings.get", {}).pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      fake.emit("message", { data: "{not json" });
      expect(yield* Fiber.join(pending)).toMatchObject({ reason: "protocol" });
      expect(fake.channel.readyState).toBe("closed");
    }),
  );

  it.effect("a subscription starts at its result and drops events written before it", () =>
    Effect.gen(function* () {
      const fake = makeChannel();
      const client = makeRtcAuthChannelClient(fake.channel);
      const updates = yield* client
        .subscribe("status.subscribe")
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      expect(fake.requests()).toMatchObject([{ id: 1, op: "status.subscribe", args: {} }]);
      fake.reply({ ev: "status", seq: 1, payload: { ...STATUS, liveChannels: 9 } });
      fake.reply({ id: 1, ok: true, result: STATUS });
      fake.reply({ ev: "access", seq: 2, payload: {} });
      fake.reply({ ev: "status", seq: 3, payload: { ...STATUS, subscription: "retrying" } });
      const [initial, event] = yield* Fiber.join(updates);
      expect(initial).toMatchObject({ _tag: "Initial", value: { liveChannels: 1, fence: "full" } });
      expect(event).toMatchObject({ _tag: "Event", seq: 3, value: { subscription: "retrying" } });
    }),
  );

  it.effect("a route's client follows its current peer and never dials", () =>
    Effect.gen(function* () {
      const link = makeRtcAuthLink();
      const notConnected = { _tag: "RtcAuthUnavailable", reason: "not_connected" };
      expect(yield* link.client.request("settings.get", {}).pipe(Effect.flip)).toMatchObject(
        notConnected,
      );

      const fake = makeChannel();
      const labels: Array<string> = [];
      const peer = {
        authChannel: () => {
          labels.push(RTC_AUTH_CHANNEL_LABEL);
          return fake.channel;
        },
      } as unknown as RtcPeer;
      const detach = link.attach(peer);
      const settings = yield* link.client.request("settings.get", {}).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      fake.reply({ id: 1, ok: true, result: SETTINGS });
      expect(yield* Fiber.join(settings)).toEqual(SETTINGS);
      // One channel per peer, opened on first use.
      const again = yield* link.client.request("settings.get", {}).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      fake.reply({ id: 2, ok: true, result: SETTINGS });
      yield* Fiber.join(again);
      expect(labels).toHaveLength(1);

      detach();
      expect(yield* link.client.request("settings.get", {}).pipe(Effect.flip)).toMatchObject(
        notConnected,
      );
    }),
  );
});
