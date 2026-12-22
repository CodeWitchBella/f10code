import * as NodeOS from "node:os";

import { DesktopRtcLocalBootstrapResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopGateway from "../../gateway/DesktopGateway.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

/** Relays the window's sealed frames to the primary's gateway; main never opens them. */
export const rtcLocalSignal = makeIpcMethod({
  channel: IpcChannels.RTC_LOCAL_SIGNAL_CHANNEL,
  payload: Schema.Struct({ topic: Schema.String, body: Schema.String }),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.rtcLocal.signal")(function* ({ topic, body }) {
    const parent = yield* DesktopGateway.DesktopGatewayParent;
    return yield* parent.signal(topic, body);
  }),
});

/** The window's one pairing; the gateway allows it only while no remote device is paired. */
export const rtcLocalBootstrap = makeIpcMethod({
  channel: IpcChannels.RTC_LOCAL_BOOTSTRAP_CHANNEL,
  payload: Schema.Void,
  result: DesktopRtcLocalBootstrapResult,
  handler: Effect.fn("desktop.ipc.rtcLocal.bootstrap")(function* () {
    const parent = yield* DesktopGateway.DesktopGatewayParent;
    const { primaryBackendStartup } = yield* DesktopState.DesktopState;
    // A gateway that exits (a fence refusal, say) never reports Node ready: the backend's startup
    // failure ends the wait, and its error window shows the gateway's own reason.
    const startFailed = SubscriptionRef.changes(primaryBackendStartup).pipe(
      Stream.filter((startup) => startup._tag === "Failing"),
      Stream.runHead,
      Effect.andThen(parent.status),
      Effect.map((status) => ({
        _tag: "Refused" as const,
        error: Option.exists(status, DesktopGateway.isNodeCrashLooping)
          ? "node_crash_loop"
          : "start_failed",
      })),
    );
    return yield* parent.bootstrap(NodeOS.hostname().slice(0, 80)).pipe(
      Effect.catchTags({
        GatewayParentUnavailableError: () =>
          Effect.succeed({ _tag: "Refused", error: "not_ready" } as const),
      }),
      Effect.raceFirst(startFailed),
    );
  }),
});
