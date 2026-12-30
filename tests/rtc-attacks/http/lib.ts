// A paired werift client whose "http" channel carries the production executor
// (packages/client-runtime/src/rtc/httpExecutor.ts) for honest traffic and raw frames
// (packages/shared/src/rtc/httpChannelFrames.ts) for hostile ones.
import * as L from "../common/lib.ts";
import * as F from "@t3tools/shared/rtc/httpChannelFrames";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
const X = await import(`${L.W}/packages/client-runtime/src/rtc/httpExecutor.ts`);
export { F, X };
const { sleep } = L;

/** Keeps the RPC session alive like a real client (one getConfig every 4 s), so the env's idle timeout never fires. */
const keepRpcAlive = (dc: any) =>
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        const ws = new DataChannelWebSocket(dc);
        const protocol = yield* Layer.build(
          Layer.effect(
            RpcClient.Protocol,
            RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.effect(
                  Socket.Socket,
                  Socket.fromWebSocket(
                    Effect.acquireRelease(
                      Effect.succeed(ws as unknown as globalThis.WebSocket),
                      () => Effect.void,
                    ),
                    { disableReconnects: true } as never,
                  ),
                ),
                RpcSerialization.layerJson,
              ),
            ),
          ),
        );
        const client: any = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
        for (;;) {
          yield* client[WS_METHODS.serverGetConfig]({}).pipe(
            Effect.timeout("10 seconds"),
            Effect.ignore,
          );
          yield* Effect.sleep("4 seconds");
        }
      }),
    ) as any,
  );
/** The peer's "http" channel once it is open. */
export const openHttp = async (peer: any) => {
  let http: any;
  for (let i = 0; i < 100 && !(http = peer.httpChannel()); i++) await sleep(50);
  if (!http) throw new Error("no http channel");
  for (let i = 0; i < 200 && http.readyState !== "open"; i++) await sleep(25);
  if (http.readyState !== "open") throw new Error(`http channel ${http.readyState}`);
  return http;
};
/** The production HTTP executor on a werift "http" channel. */
export const executorOf = (http: any) => X.makeRtcHttpExecutor(asBrowserChannel(http));
export interface Conn {
  peer: any;
  http: any;
  exec: any;
  frames: F.HttpChannelFrame[];
  rawMessages: number;
  closedAt: number | undefined;
  rpcClosedAt: number | undefined;
  close: () => void;
}
/** Production dial (rpc up, one getConfig), then waits for the "http" channel to open. */
export const connect = async (
  pairing: L.Pairing,
  actor: string,
  opts: { executor?: boolean } = {},
): Promise<Conn> => {
  const o = await L.prodDial(pairing, actor, { keep: true, rpc: false });
  if (!o.ok) throw new Error(`dial failed: ${L.describeError(o.error)}`);
  const peer = o.value.peer;
  const keeper = keepRpcAlive(peer.channel);
  const http = await openHttp(peer);
  const conn: Conn = {
    peer,
    http,
    exec: undefined,
    frames: [],
    rawMessages: 0,
    closedAt: undefined,
    rpcClosedAt: undefined,
    close: () => {
      Effect.runFork(Fiber.interrupt(keeper));
      peer.close();
    },
  };
  http.addEventListener("close", () => (conn.closedAt ??= Date.now()));
  peer.channel.addEventListener("close", () => (conn.rpcClosedAt ??= Date.now()));
  if (opts.executor !== false) conn.exec = executorOf(http);
  else
    http.addEventListener("message", (e: any) => {
      conn.rawMessages++;
      const d = e.data;
      const bytes =
        typeof d === "string"
          ? undefined
          : new Uint8Array(
              d instanceof ArrayBuffer
                ? d
                : d.buffer
                  ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)
                  : d,
            );
      const f = bytes && F.decodeFrame(bytes);
      if (f) conn.frames.push(f);
    });
  return conn;
};
/** werift hands Buffers to listeners; browsers (binaryType "arraybuffer") hand ArrayBuffers. */
const toAb = (d: any) =>
  typeof d === "string" || d instanceof ArrayBuffer ? d : new Uint8Array(d).slice().buffer;
const asBrowserChannel = (raw: any) => {
  const wrapped = new Map<any, any>();
  return new Proxy(raw, {
    get(t, k) {
      if (k === "addEventListener")
        return (type: string, l: any) => {
          const w = type === "message" ? (e: any) => l({ data: toAb(e.data) }) : l;
          wrapped.set(l, w);
          t.addEventListener(type, w);
        };
      if (k === "removeEventListener")
        return (type: string, l: any) => t.removeEventListener?.(type, wrapped.get(l) ?? l);
      if (k === "send")
        return (d: any) =>
          t.send(
            typeof d === "string"
              ? d
              : Buffer.from(d instanceof ArrayBuffer ? new Uint8Array(d) : d),
          );
      const v = (t as any)[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
    set(t, k, v) {
      (t as any)[k] = v;
      return true;
    },
  });
};
export const open = (c: Conn) => c.http.readyState === "open";
export const send = (c: Conn, bytes: Uint8Array | string) =>
  c.http.send(typeof bytes === "string" ? bytes : Buffer.from(bytes));
export const waitFor = async (pred: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!pred() && Date.now() - t < ms) await sleep(20);
  return pred();
};
export const framesOf = (c: Conn, stream: number) => c.frames.filter((f) => f.stream === stream);
export const resOf = (c: Conn, stream: number) =>
  c.frames.find((f) => f.stream === stream && f.type === "res") as any;
export const resetOf = (c: Conn, stream: number) =>
  c.frames.find((f) => f.stream === stream && f.type === "reset") as any;
/** Raw GET (or any method) on a raw connection; returns status (or reset code) and body text. */
export const rawRequest = async (
  c: Conn,
  stream: number,
  head: { m: string; p: string; h?: [string, string][]; ws?: boolean; hold?: boolean },
  body?: Uint8Array,
  ms = 5000,
) => {
  send(
    c,
    F.encodeRequest(stream, {
      m: head.m,
      p: head.p,
      h: head.h ?? [],
      ...(head.ws ? { ws: true } : {}),
    } as any),
  );
  if (body) send(c, F.encodeData(stream, body));
  if (!head.ws && !head.hold) send(c, F.encodeEnd(stream));
  await waitFor(() => !!resOf(c, stream) || !!resetOf(c, stream) || !open(c), ms);
  const res = resOf(c, stream);
  if (res) {
    send(c, F.encodeCredit(stream, F.INITIAL_CREDIT * 64));
    await waitFor(
      () => framesOf(c, stream).some((f) => f.type === "end" || f.type === "reset") || !open(c),
      ms,
    );
  }
  const data = framesOf(c, stream)
    .filter((f) => f.type === "data")
    .map((f: any) => Buffer.from(f.data));
  return {
    status: res?.head.s as number | undefined,
    headers: (res?.head.h ?? []) as [string, string][],
    reset: resetOf(c, stream)?.code as string | undefined,
    body: Buffer.concat(data),
    open: open(c),
  };
};
