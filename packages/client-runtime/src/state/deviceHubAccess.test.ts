import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { type PreparedConnection, RtcConnectionTarget } from "../connection/model.ts";
import type { RtcHttpLink } from "../rtc/httpLink.ts";
import { getEnvironmentSpeechStreamUrl } from "../voice-input/environment.ts";
import { resolveDeviceHubAccess } from "./deviceHubAccess.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const BASE = "https://app.example.test/__f10/env/environment-1/";
const opened: Array<string> = [];
const rtcHttp = {
  fetch: () => Promise.reject(new Error("unused")),
  webSocket: (url: string) => {
    opened.push(url);
    return new EventTarget();
  },
} as unknown as RtcHttpLink;

const rtcPrepared = (http?: "unavailable"): PreparedConnection => ({
  environmentId: ENVIRONMENT_ID,
  label: "Desk",
  httpBaseUrl: BASE,
  socketUrl: "wss://rtc.invalid/ws",
  httpAuthorization: null,
  target: new RtcConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Desk",
    connectionId: "rtc",
  }),
  rtcHttp,
  ...(http === undefined ? {} : { http }),
});

describe("WebSocket routes on an RTC route", () => {
  it.effect("open on the channel without a ticket, and only while HTTP is up", () =>
    Effect.gen(function* () {
      const access = yield* resolveDeviceHubAccess({
        prepared: rtcPrepared(),
        hubBasePath: "/api/preview-stream",
      });
      expect(access).toMatchObject({
        httpBase: `${BASE}api/preview-stream`,
        wsBase: `${BASE.replace("https", "wss")}api/preview-stream`,
        query: {},
        credentials: false,
      });
      access.rtc?.webSocket(`${access.wsBase}/ws?tabId=t`);
      expect(opened).toEqual([`${BASE.replace("https", "wss")}api/preview-stream/ws?tabId=t`]);

      const refused = yield* resolveDeviceHubAccess({
        prepared: rtcPrepared("unavailable"),
        hubBasePath: "/api/device-hub",
      }).pipe(Effect.flip);
      expect(refused._tag).toBe("RemoteEnvironmentHttpUnavailableError");

      expect(yield* getEnvironmentSpeechStreamUrl(rtcPrepared())).toBe(
        `${BASE.replace("https", "wss")}ws/voice`,
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
});
