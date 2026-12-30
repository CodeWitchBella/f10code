import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import { decodeFrame } from "@t3tools/shared/rtc/httpChannelFrames";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import type { RtcHttpBridge } from "./httpLink.ts";
import { makeRtcHttpLink } from "./httpLink.ts";
import type { RtcPeer } from "./peer.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env-1");
const BASE_URL = "https://app.example/__f10/env/env-1/";

const fakeHttpChannel = () => {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const sent: Array<Uint8Array> = [];
  const channel: DataChannelLike & { readyState: string } = {
    readyState: "connecting",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: (data) => void sent.push(data as Uint8Array),
    close: () => undefined,
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  const emit = (type: "open" | "close") => {
    channel.readyState = type === "open" ? "open" : "closed";
    for (const listener of listeners.get(type) ?? []) listener({});
  };
  return { channel, sent, emit };
};

const setup = () => {
  const http = fakeHttpChannel();
  const peer = {
    httpChannel: () => http.channel,
    path: async () => undefined,
  } as unknown as RtcPeer;
  const ready: Array<(ready: boolean) => void> = [];
  const bridge: RtcHttpBridge["Service"] = {
    baseUrl: () => BASE_URL,
    attach: (_environmentId, _executor, onReady) => {
      ready.push(onReady);
      return () => undefined;
    },
  };
  const { link, attach } = makeRtcHttpLink({
    environmentId: ENVIRONMENT_ID,
    baseUrl: BASE_URL,
    bridge: Option.some(bridge),
  });
  let lost = 0;
  const detach = attach(peer, () => {
    lost += 1;
  });
  return { http, link, ready, detach, lost: () => lost };
};

describe("makeRtcHttpLink", () => {
  it("is available once the channel is open and the bridge ready, and reconnects if it drops", async () => {
    const { http, link, ready, lost } = setup();
    expect(link.available()).toBe(false);
    http.emit("open");
    // Open, but the Service Worker doesn't control the page yet.
    expect(link.available()).toBe(false);
    ready[0]!(true);
    expect(link.available()).toBe(true);

    const pending = link.fetch(`${BASE_URL}api/orchestration/threads/t1/history?before=4`);
    await vi.waitFor(() => expect(http.sent.length).toBeGreaterThan(0));
    expect(decodeFrame(http.sent[0]!)).toMatchObject({
      type: "req",
      head: { m: "GET", p: "/api/orchestration/threads/t1/history?before=4" },
    });

    // Nothing outside the environment's prefix goes onto its channel.
    await expect(link.fetch("https://app.example/api/projects")).rejects.toThrow("base URL");

    http.emit("close");
    await expect(pending).rejects.toThrow("the channel closed");
    expect(link.available()).toBe(false);
    expect(lost()).toBe(1);
  });

  it("leaves HTTP off without a reconnect when the server never opens the channel", async () => {
    const { http, link, lost } = setup();
    http.emit("close");
    expect(lost()).toBe(0);
    expect(link.available()).toBe(false);
    await expect(link.fetch(`${BASE_URL}api/projects`)).rejects.toThrow("not connected");
  });
});
