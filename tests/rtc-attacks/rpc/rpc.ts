// Plain RPC calls on a dialed peer's channel, without the supervisor: packaged.ts and bench.ts.
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
export const clientOn = async (channel: any) => {
  const ws = new DataChannelWebSocket(channel);
  const closed: { at?: number; code?: number; reason?: string } = {};
  ws.addEventListener("close", (e: any) =>
    Object.assign(closed, { at: Date.now(), code: e.code, reason: e.reason }),
  );
  const scope = Effect.runSync(Scope.make());
  const socket = Layer.effect(
    Socket.Socket,
    Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.succeed(ws as unknown as globalThis.WebSocket),
        () => Effect.void,
      ),
      { disableReconnects: true } as never,
    ),
  );
  const protocol = Layer.effect(
    RpcClient.Protocol,
    RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
  ).pipe(Layer.provide(Layer.mergeAll(socket, RpcSerialization.layerJson)));
  const client: any = await Effect.runPromise(
    Effect.gen(function* () {
      const p = yield* Layer.build(protocol);
      return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(p));
    }).pipe(Scope.provide(scope)) as any,
  );
  const call = async (
    method: string,
    payload: unknown = {},
  ): Promise<{ ok: boolean; value?: any; error?: string }> => {
    const exit: any = await Effect.runPromise(
      Effect.exit(client[method](payload).pipe(Effect.timeout("20 seconds"))) as any,
    );
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
    const e: any = Option.getOrUndefined(Cause.findErrorOption((exit as any).cause));
    return { ok: false, error: e ? `${e._tag}: ${e.message}` : "defect" };
  };
  return { call, closed, client, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};
