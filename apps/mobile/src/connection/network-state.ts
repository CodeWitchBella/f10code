import { Connectivity, type NetworkStatus } from "@t3tools/client-runtime/connection";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Network from "expo-network";
import type { AppStateStatus } from "react-native";

export interface RemovableSubscription {
  readonly remove: () => void;
}

export interface MobileNetworkAdapter {
  readonly getNetworkState: () => Promise<Network.NetworkState>;
  readonly addNetworkStateListener: (
    listener: (state: Network.NetworkState) => void,
  ) => RemovableSubscription;
  readonly addAppStateListener: (
    listener: (state: AppStateStatus) => void,
  ) => RemovableSubscription;
  /** Changes with the usable interface address set; absent where no native module reports it. */
  readonly networkFingerprint?: () => string | undefined;
}

const NETWORK_PATH_SETTLE = Duration.seconds(1);

interface PendingRead {
  readonly order: number;
  readonly promise: Promise<Network.NetworkState>;
}

interface PendingForegroundBroadcast {
  readonly order: number;
  readonly targets: Set<(status: NetworkStatus) => void>;
}

function networkStatusFromState(state: Network.NetworkState): NetworkStatus {
  if (state.isConnected === false) {
    return "offline";
  }
  if (state.isConnected === true) {
    return "online";
  }
  return "unknown";
}

export function createMobileNetworkState(adapter: MobileNetworkAdapter) {
  let order = 0;
  let latestResolved: {
    readonly order: number;
    readonly state: Network.NetworkState;
  } | null = null;
  let inFlight: PendingRead | null = null;
  let pendingForeground: PendingForegroundBroadcast | null = null;

  const statusListeners = new Set<(status: NetworkStatus) => void>();
  const stateListeners = new Set<(state: Network.NetworkState) => void>();
  const resumeListeners = new Set<(state: Network.NetworkState) => void>();
  let networkSubscription: RemovableSubscription | null = null;
  let appStateSubscription: RemovableSubscription | null = null;
  let attachingAppState = false;

  const needsAppStateSubscription = () =>
    statusListeners.size > 0 || resumeListeners.size > 0 || inFlight !== null;

  const clearInFlight = () => {
    if (inFlight === null) {
      return;
    }
    inFlight = null;
    syncAppStateSubscription();
  };

  const startOrJoinRead = (): PendingRead => {
    if (inFlight !== null) {
      return inFlight;
    }

    const readOrder = ++order;
    let raw: Promise<Network.NetworkState>;
    try {
      raw = adapter.getNetworkState();
    } catch (error) {
      return { order: readOrder, promise: Promise.reject(error) };
    }

    const promise = Promise.resolve(raw).then(
      (state) => {
        if (inFlight?.promise === promise) {
          clearInFlight();
        }
        if (latestResolved !== null && latestResolved.order > readOrder) {
          return latestResolved.state;
        }
        latestResolved = { order: readOrder, state };
        return state;
      },
      (error) => {
        if (inFlight?.promise === promise) {
          clearInFlight();
        }
        if (latestResolved !== null && latestResolved.order > readOrder) {
          return latestResolved.state;
        }
        throw error;
      },
    );

    const pending: PendingRead = { order: readOrder, promise };
    inFlight = pending;
    syncAppStateSubscription();
    return pending;
  };

  const readNetworkState = () => startOrJoinRead().promise;

  const syncNetworkSubscription = () => {
    const needed = statusListeners.size > 0 || stateListeners.size > 0;
    if (needed && networkSubscription === null) {
      const subscription = adapter.addNetworkStateListener((state) => {
        const eventOrder = ++order;
        latestResolved = { order: eventOrder, state };
        pendingForeground = null;
        clearInFlight();
        const status = networkStatusFromState(state);
        for (const listener of Array.from(statusListeners)) {
          if (statusListeners.has(listener)) {
            listener(status);
          }
        }
        for (const listener of Array.from(stateListeners)) {
          if (stateListeners.has(listener)) {
            listener(state);
          }
        }
      });
      if (statusListeners.size === 0 && stateListeners.size === 0) {
        subscription.remove();
      } else {
        networkSubscription = subscription;
      }
    } else if (!needed && networkSubscription !== null) {
      const subscription = networkSubscription;
      networkSubscription = null;
      clearInFlight();
      subscription.remove();
    }
  };

  const syncAppStateSubscription = () => {
    if (attachingAppState) {
      return;
    }
    const needed = needsAppStateSubscription();
    if (needed && appStateSubscription === null) {
      attachingAppState = true;
      let subscription: RemovableSubscription;
      try {
        subscription = adapter.addAppStateListener((appState) => {
          if (appState === "background") {
            // Do not reuse a pre-background read after returning to the foreground.
            pendingForeground = null;
            clearInFlight();
            return;
          }
          if (appState !== "active") {
            return;
          }
          if (resumeListeners.size > 0) {
            const targets = new Set(resumeListeners);
            void startOrJoinRead()
              .promise.then((state) => {
                for (const listener of targets) {
                  if (resumeListeners.has(listener)) listener(state);
                }
              })
              .catch(() => undefined);
          }
          if (statusListeners.size === 0) {
            return;
          }
          const read = startOrJoinRead();
          if (pendingForeground !== null && pendingForeground.order === read.order) {
            for (const listener of statusListeners) {
              pendingForeground.targets.add(listener);
            }
            return;
          }
          const broadcast: PendingForegroundBroadcast = {
            order: read.order,
            targets: new Set(statusListeners),
          };
          pendingForeground = broadcast;
          void read.promise
            .then((state) => {
              if (pendingForeground !== broadcast) {
                return;
              }
              pendingForeground = null;
              if (latestResolved !== null && latestResolved.order > read.order) {
                return;
              }
              const status = networkStatusFromState(state);
              for (const listener of broadcast.targets) {
                if (statusListeners.has(listener)) {
                  listener(status);
                }
              }
            })
            .catch(() => {
              if (pendingForeground === broadcast) {
                pendingForeground = null;
              }
            });
        });
      } finally {
        attachingAppState = false;
      }
      if (!needsAppStateSubscription()) {
        subscription.remove();
      } else {
        appStateSubscription = subscription;
      }
    } else if (!needed && appStateSubscription !== null) {
      const subscription = appStateSubscription;
      appStateSubscription = null;
      pendingForeground = null;
      subscription.remove();
    }
  };

  const subscribeStatus = (listener: (status: NetworkStatus) => void) => {
    statusListeners.add(listener);
    syncNetworkSubscription();
    syncAppStateSubscription();
    return () => {
      statusListeners.delete(listener);
      if (statusListeners.size === 0) {
        pendingForeground = null;
      }
      syncNetworkSubscription();
      syncAppStateSubscription();
    };
  };

  const subscribeState = (listener: (state: Network.NetworkState) => void) => {
    stateListeners.add(listener);
    syncNetworkSubscription();
    return () => {
      stateListeners.delete(listener);
      syncNetworkSubscription();
    };
  };

  const subscribeResume = (listener: (state: Network.NetworkState) => void) => {
    resumeListeners.add(listener);
    syncAppStateSubscription();
    return () => {
      resumeListeners.delete(listener);
      syncAppStateSubscription();
    };
  };

  const layerConnectivity = Connectivity.layer({
    status: Effect.tryPromise({
      try: readNetworkState,
      catch: () => undefined,
    }).pipe(
      Effect.match({
        onFailure: () => "unknown" as const,
        onSuccess: networkStatusFromState,
      }),
    ),
    changes: Stream.callback((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          subscribeStatus((status) => {
            Queue.offerUnsafe(queue, status);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      ).pipe(Effect.asVoid),
    ),
  });

  /**
   * Wake connections on network path changes; online/offline misses Wi-Fi-to-cellular moves. Events
   * settle for a second (a move reports offline, then the new network), and only a new type or
   * interface address set counts: a re-dialled RTC route costs an ntfy publish and a few seconds.
   */
  const networkPathChanges: Stream.Stream<"network-changed"> = Stream.suspend(() => {
    let previous: string | undefined;
    const pathOf = (state: Network.NetworkState) => {
      if (state.isConnected !== true) return undefined;
      let fingerprint: string | undefined;
      try {
        fingerprint = adapter.networkFingerprint?.();
      } catch {
        fingerprint = undefined;
      }
      return `${state.type}:${fingerprint ?? ""}`;
    };
    return Stream.callback<Network.NetworkState>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let active = true;
          let sawEvent = false;
          const unsubscribe = subscribeState((state) => {
            sawEvent = true;
            Queue.offerUnsafe(queue, state);
          });
          // Seed the current path: the listener reports only changes and would miss the first move.
          void readNetworkState()
            .then((state) => {
              if (active && !sawEvent && previous === undefined) previous = pathOf(state);
            })
            .catch(() => undefined);
          // A resume already re-dials or probes, so a move made while away is not news.
          const unsubscribeResume = subscribeResume((state) => {
            if (active) previous = pathOf(state) ?? previous;
          });
          return () => {
            active = false;
            unsubscribe();
            unsubscribeResume();
          };
        }),
        (close) => Effect.sync(close),
      ).pipe(Effect.asVoid),
    ).pipe(
      Stream.debounce(NETWORK_PATH_SETTLE),
      Stream.filter((state) => {
        const path = pathOf(state);
        if (path === undefined) return false;
        const changed = previous !== undefined && path !== previous;
        previous = path;
        return changed;
      }),
      Stream.as("network-changed" as const),
    );
  });

  return {
    layerConnectivity,
    networkPathChanges,
    readNetworkState,
  };
}
