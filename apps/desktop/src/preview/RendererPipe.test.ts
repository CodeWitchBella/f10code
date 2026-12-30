import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPreviewPipeMessage } from "@t3tools/contracts/ipc";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  dialRendererPipe,
  PIPE_WINDOW_BYTES,
  type PipeHost,
  type PipePort,
} from "./RendererPipe.ts";

const environmentId = EnvironmentId.make("env-rtc");

/** Main's end of the channel, and what the "window" saw and can answer with. */
const fakeWindow = (options: { readonly gone?: boolean } = {}) => {
  const listeners = new Map<string, Array<(event: { readonly data: unknown }) => void>>();
  const received: Array<DesktopPreviewPipeMessage> = [];
  let closed = false;
  const port: PipePort = {
    postMessage: (message) => {
      // Structured clone: the window gets a copy.
      received.push(
        message.type === "data" ? { type: "data", chunk: message.chunk.slice() } : message,
      );
    },
    on: (event: string, listener: (event: { readonly data: unknown }) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    start: () => undefined,
    close: () => {
      closed = true;
    },
  };
  const requests: Array<unknown> = [];
  const host: PipeHost = {
    channel: () => ({ local: port, remote: "remote-port" }),
    post: (request) => {
      requests.push(request);
      return options.gone !== true;
    },
  };
  const answer = (message: DesktopPreviewPipeMessage) => {
    for (const listener of listeners.get("message") ?? []) listener({ data: message });
  };
  const disconnect = () => {
    for (const listener of listeners.get("close") ?? []) listener({ data: undefined });
  };
  return { host, requests, received, answer, disconnect, isClosed: () => closed };
};

const sent = (received: ReadonlyArray<DesktopPreviewPipeMessage>, type: string) =>
  received.filter((message) => message.type === type);

it.effect("refuses the connection when there is no window, or it never opens the tunnel", () =>
  Effect.gen(function* () {
    const gone = fakeWindow({ gone: true });
    const noWindow = yield* dialRendererPipe(gone.host, environmentId, 5173).pipe(
      Effect.scoped,
      Effect.exit,
    );
    assert.isTrue(Exit.isFailure(noWindow));

    const refusing = fakeWindow();
    let portRefused = false;
    const fiber = yield* dialRendererPipe(refusing.host, environmentId, 5173, () => {
      portRefused = true;
    }).pipe(Effect.scoped, Effect.exit, Effect.forkChild({ startImmediately: true }));
    expect(refusing.requests).toEqual([{ environmentId, port: 5173 }]);
    refusing.answer({ type: "refused" });
    refusing.disconnect();
    assert.isTrue(Exit.isFailure(yield* Fiber.join(fiber)));
    expect(portRefused).toBe(true);
    expect(refusing.isClosed()).toBe(true);

    // A port posted during a reload is never answered: the open wait gives up.
    const silent = fakeWindow();
    const waiting = yield* dialRendererPipe(silent.host, environmentId, 5173).pipe(
      Effect.scoped,
      Effect.exit,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("30 seconds");
    assert.isTrue(Exit.isFailure(yield* Fiber.join(waiting)));
    expect(sent(silent.received, "end")).toHaveLength(1);
    expect(silent.isClosed()).toBe(true);
  }),
);

it.effect("pipes bytes both ways within its window and ends with the scope", () =>
  Effect.gen(function* () {
    const window = fakeWindow();
    const scope = yield* Scope.make();
    const dial = yield* dialRendererPipe(window.host, environmentId, 5173).pipe(
      Scope.provide(scope),
      Effect.forkChild({ startImmediately: true }),
    );
    window.answer({ type: "open" });
    const pipe = yield* Fiber.join(dial);

    // Page to environment: copied chunks, held once a window's worth is unacknowledged.
    const chunk = new Uint8Array(PIPE_WINDOW_BYTES / 2).fill(1);
    yield* pipe.writer.writeAll([chunk, chunk]);
    const blocked = yield* pipe.writer
      .write(Uint8Array.of(9))
      .pipe(Effect.forkChild({ startImmediately: true }));
    expect(sent(window.received, "data")).toHaveLength(2);
    window.answer({ type: "ack", bytes: PIPE_WINDOW_BYTES });
    yield* Fiber.join(blocked);
    expect(sent(window.received, "data")).toHaveLength(3);

    // Environment to page: each pull takes what arrived and acknowledges it.
    window.answer({ type: "data", chunk: Uint8Array.of(1, 2) });
    window.answer({ type: "data", chunk: Uint8Array.of(3) });
    const pulled = yield* pipe.pull;
    expect(pulled.map((part) => [...part])).toEqual([[1, 2], [3]]);
    expect(sent(window.received, "ack")).toEqual([{ type: "ack", bytes: 3 }]);

    // The environment closing ends the reads; this side's close tells the window.
    window.answer({ type: "data", chunk: Uint8Array.of(4) });
    window.answer({ type: "end" });
    expect((yield* pipe.pull).map((part) => [...part])).toEqual([[4]]);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(pipe.pull)));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(pipe.writer.write(Uint8Array.of(5)))));
    yield* Scope.close(scope, Exit.void);
    expect(window.isClosed()).toBe(true);
  }),
);

it.effect("tells the window when the connection ends first", () =>
  Effect.gen(function* () {
    const window = fakeWindow();
    const scope = yield* Scope.make();
    const dial = yield* dialRendererPipe(window.host, environmentId, 8080).pipe(
      Scope.provide(scope),
      Effect.forkChild({ startImmediately: true }),
    );
    window.answer({ type: "open" });
    yield* Fiber.join(dial);
    yield* Scope.close(scope, Exit.void);
    expect(sent(window.received, "end")).toEqual([{ type: "end" }]);
    expect(window.isClosed()).toBe(true);
  }),
);
