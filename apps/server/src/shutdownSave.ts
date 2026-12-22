import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Whoever stops this server and kills it after a while: each is told, synchronously from the stop
 * signal, that VMs are being saved and it must wait longer.
 */
export const ShutdownSaveListeners = Context.Reference<Set<() => void>>(
  "t3/shutdownSave/ShutdownSaveListeners",
  { defaultValue: () => new Set() },
);

export const onShutdownSave = Effect.fn("onShutdownSave")(function* (listener: () => void) {
  const listeners = yield* ShutdownSaveListeners;
  yield* Effect.acquireRelease(
    Effect.sync(() => listeners.add(listener)),
    () => Effect.sync(() => listeners.delete(listener)),
  );
});
