import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

vi.mock("@effect/platform-node/NodeStream", () => ({ fromReadable: vi.fn() }));
vi.mock("node:net", () => ({
  Socket: class {
    destroy() {}
  },
}));

const withChannel = <A, E>(
  use: (
    channel: DesktopBrowserChannel.DesktopBrowserChannel["Service"],
    send: (event: object) => Effect.Effect<boolean>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    return yield* Effect.gen(function* () {
      return yield* use(yield* DesktopBrowserChannel.DesktopBrowserChannel, (event) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`)),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

it.effect("closes Playwright's connection when the tab detaches, so no command waits forever", () =>
  withChannel((channel, send) =>
    Effect.gen(function* () {
      const key = { threadId: "thread-1", tabId: "tab-1" };
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      const transport = yield* channel.transport(key);
      const received = yield* Deferred.make<object>();
      const closed = yield* Deferred.make<void>();
      transport.onmessage = (message) => Deferred.doneUnsafe(received, Exit.succeed(message));
      transport.onclose = () => Deferred.doneUnsafe(closed, Exit.void);

      yield* send({ type: "cdp", ...key, message: '{"id":1,"result":{}}' });
      expect(yield* Deferred.await(received)).toEqual({ id: 1, result: {} });
      yield* send({ type: "detached", ...key });
      yield* Deferred.await(closed);
    }),
  ),
);

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  withChannel((channel, send) =>
    Effect.gen(function* () {
      const key = { threadId: "thread-1", tabId: "tab-1" };

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }),
  ),
);
