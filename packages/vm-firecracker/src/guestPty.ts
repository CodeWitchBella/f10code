/**
 * A guest agent terminal as the `PtyProcess` the terminal manager drives: its callbacks and
 * synchronous calls over the agent's effects. Input, resizes and signals keep their order.
 */
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as GuestAgent from "./guestAgent.ts";

type Input =
  | { readonly _tag: "write"; readonly data: Uint8Array }
  | { readonly _tag: "resize"; readonly cols: number; readonly rows: number }
  | { readonly _tag: "signal"; readonly signal: GuestAgent.GuestSignal };

const isGuestSignal = (signal: string | undefined): signal is GuestAgent.GuestSignal =>
  signal === "SIGTERM" || signal === "SIGKILL" || signal === "SIGINT" || signal === "SIGHUP";
const encoder = new TextEncoder();

/**
 * Runs in `scope`; `onExit` runs once the terminal's process exited and its output was delivered,
 * outside the scope, so it may close it.
 */
export const makeGuestPty = Effect.fn("GuestPty.make")(function* (
  process: GuestAgent.GuestAgentProcess,
  onExit: Effect.Effect<void>,
  scope: Scope.Scope,
  hasChildren: (pid: number) => Effect.Effect<boolean>,
  canonicalInput: (pid: number) => Effect.Effect<boolean | undefined>,
) {
  const pid = (yield* process.session) ?? 0;
  const inputs = yield* Queue.unbounded<Input>();
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  // Output before the first listener waits for it, as node-pty's does.
  let pending: string[] = [];

  yield* Queue.take(inputs).pipe(
    Effect.flatMap((input) => {
      switch (input._tag) {
        case "write":
          return process.write(input.data);
        case "resize":
          return process.resize(input.cols, input.rows);
        case "signal":
          return process.signal(input.signal);
      }
    }),
    Effect.ignore,
    Effect.forever,
    Effect.forkIn(scope),
  );

  const delivered = yield* process.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) =>
      Effect.sync(() => {
        if (dataListeners.size === 0) pending.push(text);
        for (const listener of dataListeners) listener(text);
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );
  yield* Effect.gen(function* () {
    const exit = yield* process.exit;
    yield* Fiber.await(delivered);
    for (const listener of exitListeners) {
      listener({ exitCode: exit.code, signal: exit.signal ?? null });
    }
    yield* Effect.forkDetach(onExit);
  }).pipe(Effect.forkIn(scope));

  const pty: PtyAdapter.PtyProcess = {
    pid,
    hasRunningSubprocess: pid === 0 ? Effect.succeed(false) : hasChildren(pid),
    canonicalInput: pid === 0 ? Effect.undefined : canonicalInput(pid),
    write: (data) => {
      Queue.offerUnsafe(inputs, {
        _tag: "write",
        data: typeof data === "string" ? encoder.encode(data) : new Uint8Array(data),
      });
    },
    resize: (cols, rows) => {
      Queue.offerUnsafe(inputs, { _tag: "resize", cols, rows });
    },
    kill: (signal) => {
      Queue.offerUnsafe(inputs, {
        _tag: "signal",
        signal: isGuestSignal(signal) ? signal : "SIGHUP",
      });
    },
    onData: (callback) => {
      dataListeners.add(callback);
      if (pending.length > 0) {
        const buffered = pending;
        pending = [];
        for (const text of buffered) callback(text);
      }
      return () => dataListeners.delete(callback);
    },
    onExit: (callback) => {
      exitListeners.add(callback);
      return () => exitListeners.delete(callback);
    },
  };
  return pty;
});
