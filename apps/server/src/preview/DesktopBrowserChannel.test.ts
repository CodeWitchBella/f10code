import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

const withChannel = <A, E>(
  use: (
    channel: DesktopBrowserChannel.DesktopBrowserChannel["Service"],
    send: (event: object) => Effect.Effect<boolean>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    return yield* Effect.gen(function* () {
      return yield* use(yield* DesktopBrowserChannel.DesktopBrowserChannel, (event) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`)),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideServiceEffect(
        DesktopBrowserChannel.DesktopBrowserChannel,
        DesktopBrowserChannel.makeFromInput(Stream.fromQueue(input), () => Effect.void),
      ),
    );
  });

it.effect("gives each tab its own frames and closes only the one that detaches", () =>
  withChannel((channel, send) =>
    Effect.gen(function* () {
      const connect = Effect.fnUntraced(function* (tabId: string) {
        const key = { threadId: "thread-1", tabId };
        yield* send({ type: "attached", ...key });
        yield* channel.awaitAttached(key, "5 seconds");
        const transport = yield* channel.transport(key);
        const messages = yield* Queue.unbounded<object>();
        const closed = yield* Deferred.make<void>();
        transport.onmessage = (message) => Queue.offerUnsafe(messages, message);
        transport.onclose = () => Deferred.doneUnsafe(closed, Exit.void);
        return { key, messages, closed };
      });
      const first = yield* connect("tab-1");
      const second = yield* connect("tab-2");

      yield* send({ type: "cdp", ...second.key, message: '{"id":2,"result":{}}' });
      yield* send({ type: "cdp", ...first.key, message: '{"id":1,"result":{}}' });
      expect(yield* Queue.take(first.messages)).toEqual({ id: 1, result: {} });
      expect(yield* Queue.take(second.messages)).toEqual({ id: 2, result: {} });

      yield* send({ type: "detached", ...first.key });
      yield* Deferred.await(first.closed);
      yield* send({ type: "cdp", ...second.key, message: '{"id":3,"result":{}}' });
      expect(yield* Queue.take(second.messages)).toEqual({ id: 3, result: {} });
    }),
  ),
);

it.effect("reads on after the rest of a line a killed server left on the pipe", () =>
  Effect.gen(function* () {
    const key = { threadId: "thread-1", tabId: "tab-1" };
    const left = `Aj3k","sessionId":"x"}"}\n${JSON.stringify({ type: "attached", ...key })}\n`;
    const channel = yield* DesktopBrowserChannel.makeFromInput(
      Stream.concat(Stream.make(new TextEncoder().encode(left)), Stream.never),
      () => Effect.void,
    );
    expect(yield* channel.awaitAttached(key, "5 seconds").pipe(TestClock.withLive)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("reports a tab that detached before Playwright listened as closed on first use", () =>
  withChannel((channel, send) =>
    Effect.gen(function* () {
      const key = { threadId: "thread-1", tabId: "tab-1" };
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      const transport = yield* channel.transport(key);
      const received = yield* Deferred.make<void>();
      transport.onmessage = () => Deferred.doneUnsafe(received, Exit.void);
      yield* send({ type: "cdp", ...key, message: "{}" });
      yield* Deferred.await(received);
      const detached = yield* Stream.runHead(channel.detached).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* send({ type: "detached", ...key });
      yield* Fiber.join(detached);

      const closed = yield* Deferred.make<void>();
      transport.onclose = () => Deferred.doneUnsafe(closed, Exit.void);
      transport.send({ id: 1, method: "Browser.getVersion" });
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
      yield* send({ type: "recording", ...key, recording: true });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);
      expect(channel.isRecording(key)).toBe(true);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
      expect(channel.isRecording(key)).toBe(false);
    }),
  ),
);
