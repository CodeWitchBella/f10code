import { EnvironmentId } from "@t3tools/contracts";
import { RtcHttpBridge, type RtcHttpExecutor } from "@t3tools/client-runtime/rtc";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { layer } from "./serviceWorkerBridge";

const environmentId = EnvironmentId.make("sw-test-env");

const executor: RtcHttpExecutor = {
  closed: () => false,
  // Not a Response: its constructor would drop the Set-Cookie before the worker could.
  request: async () =>
    ({
      status: 200,
      headers: [
        ["content-type", "text/html"],
        ["set-cookie", "f10swtest=1; Path=/"],
      ],
      body: new Response("<!doctype html><p>env document</p>").body,
    }) as unknown as Response,
};

/** The browser's own load, so it goes through the Service Worker. */
const browserLoad = (url: string) => fetch(url).then((response) => response.text());

it.effect("opens an environment's document sandboxed, without its cookies", () =>
  Effect.gen(function* () {
    const bridge = yield* RtcHttpBridge;
    const ready = Promise.withResolvers<boolean>();
    yield* Effect.acquireRelease(
      Effect.sync(() => bridge.attach(environmentId, executor, ready.resolve)),
      (detach) => Effect.sync(detach),
    );
    expect(yield* Effect.promise(() => ready.promise)).toBe(true);
    const url = `${bridge.baseUrl(environmentId)}page.html`;
    const text = yield* Effect.promise(() => browserLoad(url));
    expect(text).toContain("env document");

    const frame = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("iframe"))),
      (created) => Effect.sync(() => created.remove()),
    );
    yield* Effect.promise(
      () =>
        new Promise((resolve) => {
          frame.addEventListener("load", resolve, { once: true });
          frame.src = url;
        }),
    );
    // A forced `sandbox` gives the document an opaque origin, so the app can't reach into it.
    expect(frame.contentDocument).toBeNull();
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(document.cookie).not.toContain("f10swtest")),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
