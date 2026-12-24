import { AuthAccessReadScope, AuthAccessWriteScope, AuthGrantScope } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  gatewayErrorMessage,
  generateRtcTopicPrefix,
  holdsEveryGrantScope,
  revokeOthersLocksOutDesktop,
  rtcTestHitRateLimit,
  defaultRtcWebAppUrl,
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
    expect(suggestRtcWebAppUrl(["https://rtc.invalid/", "https://box.tail.ts.net/some/path"])).toBe(
      "https://box.tail.ts.net",
    );
    expect(suggestRtcWebAppUrl(["http://10.0.0.1", "https://box.tail.ts.net/some/path"])).toBe(
      "https://box.tail.ts.net",
    );
  });

  it("starts the web app URL as the F10 team's, except where only another one can work", () => {
    const own = "https://box.tail.ts.net";
    const nightly = "0.1.16-nightly.20261223.980";
    const defaultNtfy = "https://ntfy.f10code.app/";
    expect(defaultRtcWebAppUrl(defaultNtfy, nightly, own)).toBe("https://nightly.f10code.app/app");
    expect(defaultRtcWebAppUrl(defaultNtfy, undefined, own)).toBeNull();
    expect(defaultRtcWebAppUrl("https://ntfy.example", nightly, own)).toBe(own);
  });

  it("lets only a device with every grant scope change the gateway's settings", () => {
    expect(holdsEveryGrantScope([...AuthGrantScope.literals])).toBe(true);
    expect(holdsEveryGrantScope([AuthAccessReadScope, AuthAccessWriteScope])).toBe(false);
  });

  it("names what the gateway refused", () => {
    expect(
      gatewayErrorMessage({
        code: "forbidden",
        detail: "changing remote access settings needs a device that holds every scope",
      }),
    ).toBe("Only a device that holds every permission can change these settings.");
    expect(
      gatewayErrorMessage({
        code: "invalid",
        detail:
          "ntfyUrl: https, and not this machine's loopback, link-local or unspecified address",
      }),
    ).toMatch(/^The ntfy server must use HTTPS/);
    expect(gatewayErrorMessage({ code: "prefix_locked" })).toMatch(/pairing link is open/);
    // Not saved: a change is in effect all the same, a pairing link is not.
    const unsaved = (op: string) => gatewayErrorMessage({ code: "state_unsaved", op });
    expect(unsaved("device.revoke")).toMatch(/in effect now.*a restart there may undo it/);
    expect(unsaved("pairing.create")).toMatch(/not created/);
  });

  it("warns that revoking others from a remote device locks the desktop window out", () => {
    const device = (current: boolean, deviceType: "desktop" | "unknown") => ({
      current,
      client: { deviceType },
    });
    expect(revokeOthersLocksOutDesktop([device(true, "unknown"), device(false, "desktop")])).toBe(
      true,
    );
    expect(revokeOthersLocksOutDesktop([device(true, "desktop"), device(false, "desktop")])).toBe(
      false,
    );
    expect(revokeOthersLocksOutDesktop([device(true, "unknown"), device(false, "unknown")])).toBe(
      false,
    );
  });
});
