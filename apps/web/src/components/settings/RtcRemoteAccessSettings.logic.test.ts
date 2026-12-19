import { describe, expect, it } from "vite-plus/test";

import {
  generateRtcTopicPrefix,
  rtcTestHitRateLimit,
  suggestRtcWebAppUrl,
} from "./RtcRemoteAccessSettings.logic";

describe("RTC remote access settings", () => {
  it("generates prefixes the server accepts", () => {
    expect(generateRtcTopicPrefix()).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  it("warns about the ntfy rate limit when any check got a 429", () => {
    expect(rtcTestHitRateLimit([{ id: "reach", ok: true, httpStatus: 200 }])).toBe(false);
    expect(
      rtcTestHitRateLimit([
        { id: "reach", ok: true, httpStatus: 200 },
        { id: "anon-read-reply", ok: false, httpStatus: 429 },
      ]),
    ).toBe(true);
  });

  it("suggests only an HTTPS origin for the web app", () => {
    expect(suggestRtcWebAppUrl([null, "http://192.168.1.5:3773", "app://index.html"])).toBeNull();
    expect(suggestRtcWebAppUrl(["http://10.0.0.1", "https://box.tail.ts.net/some/path"])).toBe(
      "https://box.tail.ts.net",
    );
  });
});
