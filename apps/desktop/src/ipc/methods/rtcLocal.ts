import * as NodeOS from "node:os";

import { DesktopRtcLocalBootstrapResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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
    return yield* parent.bootstrap(NodeOS.hostname().slice(0, 80)).pipe(
      Effect.catchTags({
        GatewayParentUnavailableError: () =>
          Effect.succeed({ _tag: "Refused", error: "not_ready" } as const),
      }),
    );
  }),
});
