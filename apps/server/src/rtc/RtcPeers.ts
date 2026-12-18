// The only module that talks WebRTC on the server: every peer lives in one f10-rtc-peer (Pion)
// process, framed over its stdin/stdout. The protocol contract is the comment atop
// nix/f10-rtc-peer/main.go. The process sees offer SDP and application bytes only; keys,
// signatures, caps and candidate filters stay here and in RtcSignaling.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Per-chunk pipe framing to a long-lived child; Effect's spawner stream adds per-chunk work.
import * as NodeChildProcess from "node:child_process";

import { hasRtcSignalingSettings, rtcStunUrlOf, type RtcStunUrl } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type DataChannelLike, DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import { filterCandidates, RTC_MAX_REMOTE_CANDIDATES } from "@t3tools/shared/rtc/sdp";
import {
  bundledRtcPeerFile,
  DEV_RTC_PEER,
  HOST_FILES_BUNDLED,
  type RtcPeerFileName,
  vmHostFileUrl,
} from "@t3tools/host-files/manifest";
import { ensurePinnedFile } from "@t3tools/host-files/pinned";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Pion's own errors can quote SDP lines, so only the stage and an outcome are kept. */
export class RtcPeerError extends Schema.TaggedError<RtcPeerError>()("RtcPeerError", {
  stage: Schema.Literals(["answer", "connect"]),
  /** `unavailable`: the peer process could not start, so no offer can be answered. */
  reason: Schema.Literals(["failed", "timeout", "closed", "unavailable"]),
}) {
  override get message() {
    return `RTC peer ${this.stage} ${this.reason}`;
  }
}

export interface RtcPeer {
  /** Host candidates, and srflx ones with a STUN server; the signaling fits it to the message. */
  readonly answerSdp: string;
  /** The STUN server the answer was gathered with, which the answer tells the client. */
  readonly stun: RtcStunUrl | undefined;
  /** The client's "rpc" channel once it is open, wrapped from the moment the peer existed. */
  readonly channel: Effect.Effect<DataChannelWebSocket, RtcPeerError>;
  /**
   * The client's "http" channel: `connecting` until the client opens it, which may be after
   * "rpc". Closing it leaves the peer up; it closes with the peer.
   */
  readonly http: DataChannelLike;
}

export interface RtcAnswerOptions {
  /**
   * `query-only` (default) resolves the browser's `.local` candidates with multicast queries and
   * never announces any; `off` sends no multicast and relies on peer-reflexive candidates.
   */
  readonly mdns?: "query-only" | "off";
}

/**
 * `starting`: RTC was just turned on and no process has run yet (it is being found, downloaded or
 * spawned; crash respawns never show it). `unavailable`, which wins: a start failed, until one
 * starts, or 3 processes in a row died within 30 s, until one runs 30 s. Else `ok`, also when off.
 */
export type RtcTransportState = "ok" | "starting" | "unavailable";

export class RtcPeers extends Context.Service<
  RtcPeers,
  {
    /** Answers an offer. The peer lives until the caller's scope closes. */
    readonly answer: (
      offerSdp: string,
      options?: RtcAnswerOptions,
    ) => Effect.Effect<RtcPeer, RtcPeerError, Scope.Scope>;
    /** Emits only changes. Offers fail as `unavailable` unless it is `ok`. */
    readonly transport: Stream.Stream<RtcTransportState>;
    /** This OS or architecture has no sidecar build: `unavailable` (never `starting`) while RTC is on. */
    readonly unsupported: boolean;
  }
>()("t3/rtc/RtcPeers") {}

/**
 * How long the process waits for a STUN server's reply before answering without its srflx
 * candidate (it adds a little slack, also for a slow DNS name). Under 1.5 s, so an unreachable
 * STUN server never costs a LAN or Tailscale connection more, nor nears `GATHER_TIMEOUT`.
 */
const STUN_TIMEOUT_MS = 1_200;
/** The process answers within `STUN_TIMEOUT_MS` and a little; the bound only guards a stuck peer. */
const GATHER_TIMEOUT = Duration.seconds(5);
/**
 * From the answer until the client's channel opens: the client gives up 15 s after applying the
 * answer, plus slack for ntfy delivering it.
 */
const CONNECT_TIMEOUT = Duration.seconds(20);
/**
 * Per peer, since "http" may idle: "rpc" pings after 10 s without inbound frames, so a live client
 * is never silent this long, even with hidden-tab throttling. It catches peers that wedge, such as
 * one that sent a message over SCTP's 1 MiB receive buffer (see the sidecar's protocol comment).
 */
const IDLE_TIMEOUT = Duration.seconds(60);
const HELLO_TIMEOUT = Duration.seconds(5);
/** After `stdin` closes, the process closes every peer and exits; past this it is killed. */
const STOP_GRACE = Duration.seconds(2);
const RESPAWN_BACKOFF_MIN_MS = 1_000;
const RESPAWN_BACKOFF_MAX_MS = 30_000;
/** A process that runs this long ends a crash loop. */
const HEALTHY_MS = 30_000;
const CRASH_LOOP = 3;
/** Logged on a crash, so the process must never write SDP or secrets there (Pion logging stays off). */
const STDERR_TAIL_BYTES = 4096;

const PROTOCOL_VERSION = 3;
const MAX_PAYLOAD = 256 * 1024;
/** u32 length | u8 type | u32 peer | u8 channel; the length counts everything after itself. */
const HEADER = 10;

const T_HELLO = 0;
const T_OFFER = 1;
const T_ANSWER = 2;
const T_SEND_STR = 3;
const T_SEND_BIN = 4;
const T_CLOSE = 5;
const T_SET_LOW = 6;
const T_CONFIG = 7;
const T_ERROR = 9;
const T_OPEN = 10;
const T_MSG_STR = 11;
const T_MSG_BIN = 12;
const T_DRAINED = 13;
const T_CLOSED = 14;

const CH_PEER = 0;
const CH_RPC = 1;
const CH_HTTP = 2;

const OFFER_NO_MDNS = 1;
const CLOSED_FAILED = 2;

/** Why a spawn produced no usable process: an errno code, or what went wrong after it started. */
type SpawnFailure = string;

type SidecarEnd =
  | { readonly _tag: "Stopped" }
  | {
      readonly _tag: "Crashed";
      readonly reason: "exited" | "protocol";
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stderr: string;
    };

const rtcPeerFileName = (
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): RtcPeerFileName | undefined => {
  if (platform !== "linux") return undefined;
  if (architecture === "x64") return "f10-rtc-peer";
  if (architecture === "arm64") return "f10-rtc-peer-arm64";
  return undefined;
};

/**
 * Where the sidecar binary for `name` is. A packaged server downloads the file its bundle pins to
 * `downloadTo` at first use, like the VM host files, checking its sha256 before making it
 * executable; a bundle without a pin for it has none. A dev checkout uses `vp run rtc:peer`'s.
 */
const locateRtcPeer = Effect.fn("RtcPeers.locate")(function* (
  name: RtcPeerFileName,
  downloadTo: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!HOST_FILES_BUNDLED || downloadTo === undefined) {
    const dev = yield* path.fromFileUrl(DEV_RTC_PEER).pipe(Effect.orElseSucceed(() => ""));
    if (dev !== "" && (yield* fs.exists(dev).pipe(Effect.orElseSucceed(() => false)))) return dev;
    return yield* Effect.fail<SpawnFailure>("not_found");
  }
  const pin = bundledRtcPeerFile(name);
  if (pin === undefined) return yield* Effect.fail<SpawnFailure>("not_pinned");
  const target = path.join(downloadTo, "f10-rtc-peer");
  const url = vmHostFileUrl(name, pin.sha256);
  const result = yield* fs.makeDirectory(downloadTo, { recursive: true }).pipe(
    Effect.andThen(
      ensurePinnedFile(
        target,
        { url, sha256: pin.sha256, mode: 0o755, size: pin.size },
        () => Effect.void,
      ),
    ),
    Effect.mapError((error) =>
      error._tag === "PinnedFileChecksumError"
        ? `checksum_mismatch ${url}`
        : `download_failed ${url}: ${error.message}`,
    ),
  );
  if (result === "downloaded") yield* Effect.logInfo("Downloaded the RTC peer sidecar", { url });
  return target;
});

/**
 * How this server finds its sidecar: `F10_RTC_PEER_PATH` wins (tests, harnesses), else the build
 * for its OS and architecture. Undefined where there is none: RTC can't run there.
 */
const rtcPeerLocator = Effect.fn("RtcPeers.locator")(function* (downloadTo: string | undefined) {
  const services = yield* Effect.context<RtcPeerServices>();
  const override = yield* Config.NonEmptyString("F10_RTC_PEER_PATH").pipe(
    Config.option,
    Effect.orElseSucceed(Option.none<string>),
  );
  if (Option.isSome(override)) return Effect.succeed(override.value);
  const name = rtcPeerFileName(yield* HostProcess.Platform, yield* HostProcess.Architecture);
  if (name === undefined) return undefined;
  return locateRtcPeer(name, downloadTo).pipe(Effect.provide(services));
});

const errnoCode = (error: unknown): SpawnFailure =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : "spawn_failed";

/** One channel of a peer as the W3C `RTCDataChannel` surface `DataChannelWebSocket` reads. */
class SidecarChannel implements DataChannelLike {
  readyState: "connecting" | "open" | "closing" | "closed" = "connecting";
  sawOpen = false;
  private sent = 0;
  private drained = 0;
  private low = 0;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  private readonly peer: SidecarPeer;
  readonly id: number;

  constructor(peer: SidecarPeer, id: number) {
    this.peer = peer;
    this.id = id;
  }

  /** Bytes sent minus the latest DRAINED: bytes still in the pipe count as buffered. */
  get bufferedAmount() {
    return this.sent - this.drained;
  }

  get bufferedAmountLowThreshold() {
    return this.low;
  }

  set bufferedAmountLowThreshold(value: number) {
    this.low = Math.max(0, Math.min(0xffffffff, Math.floor(value)));
    if (this.readyState === "closed") return;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32BE(this.low, 0);
    this.peer.sidecar.write(T_SET_LOW, this.peer.id, this.id, payload);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const list = this.listeners.get(type);
    if (list === undefined) this.listeners.set(type, [listener]);
    else list.push(listener);
  }

  private emit(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  send(data: string | Uint8Array) {
    if (this.readyState !== "open") {
      throw new DOMException("The data channel is not open.", "InvalidStateError");
    }
    const size = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
    // Over the limit the process would see a malformed frame and end every peer.
    if (size > MAX_PAYLOAD) throw new TypeError("The message exceeds the maximum message size.");
    const type = typeof data === "string" ? T_SEND_STR : T_SEND_BIN;
    this.peer.sidecar.write(type, this.peer.id, this.id, data, size);
    this.sent += size;
  }

  close() {
    if (this.readyState === "closing" || this.readyState === "closed") return;
    this.readyState = "closing";
    // `close` follows from CLOSED, never synchronously: DataChannelWebSocket finishes with its
    // own code right after calling this.
    if (!this.peer.sidecar.write(T_CLOSE, this.peer.id, this.id)) queueMicrotask(() => this.end());
  }

  /** After `close()` the process may still report OPEN and messages it sent before reading CLOSE. */
  onOpen() {
    this.sawOpen = true;
    if (this.readyState !== "connecting") return;
    this.readyState = "open";
    this.peer.touch();
    this.emit("open");
  }

  onMessage(data: string | ArrayBuffer) {
    if (this.readyState !== "open") return;
    this.peer.touch();
    this.emit("message", { data });
  }

  /** False when the value can't be right; the caller treats that as a protocol error. */
  onDrained(total: number): boolean {
    if (total > this.sent) return false;
    if (total <= this.drained) return true;
    const before = this.bufferedAmount;
    this.drained = total;
    if (before > this.low && this.bufferedAmount <= this.low) this.emit("bufferedamountlow");
    return true;
  }

  end() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.emit("close");
  }
}

/** One client peer in the process: its answer and its two channels, which close with it. */
class SidecarPeer {
  readonly answered = Deferred.makeUnsafe<string, RtcPeerError>();
  /** Set when the process reported ICE or DTLS failure, including a fingerprint mismatch. */
  failed = false;
  /** When any channel last opened or received; the idle timeout is per peer. */
  lastReceivedNanos: bigint;
  readonly rpc: SidecarChannel;
  readonly http: SidecarChannel;
  private closing = false;

  readonly sidecar: Sidecar;
  readonly id: number;
  /** The STUN server the process gathers this peer's answer with. */
  readonly stun: RtcStunUrl | undefined;

  constructor(sidecar: Sidecar, id: number, stun: RtcStunUrl | undefined) {
    this.sidecar = sidecar;
    this.id = id;
    this.stun = stun;
    this.lastReceivedNanos = sidecar.clock.monotonicTimeNanosUnsafe();
    this.rpc = new SidecarChannel(this, CH_RPC);
    this.http = new SidecarChannel(this, CH_HTTP);
  }

  channel(id: number) {
    return id === CH_RPC ? this.rpc : id === CH_HTTP ? this.http : undefined;
  }

  touch() {
    this.lastReceivedNanos = this.sidecar.clock.monotonicTimeNanosUnsafe();
  }

  close() {
    if (this.closing) return;
    this.closing = true;
    if (!this.sidecar.write(T_CLOSE, this.id, CH_PEER)) queueMicrotask(() => this.end());
  }

  /** The peer is gone: the answer it never gave fails and both channels close. */
  end() {
    this.closing = true;
    Deferred.doneUnsafe(
      this.answered,
      Effect.fail(new RtcPeerError({ stage: "answer", reason: "failed" })),
    );
    this.rpc.end();
    this.http.end();
  }
}

/** One f10-rtc-peer process and every peer in it. */
class Sidecar {
  readonly peers = new Map<number, SidecarPeer>();
  /** Resolves on a matching HELLO; fails if the process can't start or speak the protocol. */
  readonly hello = Deferred.makeUnsafe<void, SpawnFailure>();
  readonly ended = Deferred.makeUnsafe<SidecarEnd>();
  readonly startedMillis: number;
  endedMillis = 0;
  private stopping = false;
  private dead = false;
  private nextPeer = 1;
  private chunks: Array<Buffer> = [];
  private size = 0;
  private stderrTail = Buffer.alloc(0);

  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  readonly clock: Clock.Clock;

  constructor(child: NodeChildProcess.ChildProcessWithoutNullStreams, clock: Clock.Clock) {
    this.child = child;
    this.clock = clock;
    this.startedMillis = clock.currentTimeMillisUnsafe();
    child.on("error", (error) => {
      Deferred.doneUnsafe(this.hello, Effect.fail(errnoCode(error)));
      this.die("exited");
    });
    // A write after the process died fails with EPIPE; `close` below already handles the death.
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      const joined = Buffer.concat([this.stderrTail, chunk]);
      this.stderrTail = joined.subarray(Math.max(0, joined.length - STDERR_TAIL_BYTES));
    });
    // After stdout ends, so every frame the process wrote has been read.
    child.on("close", () => this.die("exited"));
  }

  get alive() {
    return !this.dead;
  }

  /** Writes one frame; false when the process is gone. */
  write(
    type: number,
    peer: number,
    channel: number,
    data: string | Uint8Array = Buffer.alloc(0),
    size?: number,
  ) {
    if (this.dead) return false;
    const length =
      size ?? (typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength);
    const frame = Buffer.allocUnsafe(HEADER + length);
    frame.writeUInt32BE(HEADER - 4 + length, 0);
    frame.writeUInt8(type, 4);
    frame.writeUInt32BE(peer, 5);
    frame.writeUInt8(channel, 9);
    if (typeof data === "string") frame.write(data, HEADER, "utf8");
    else frame.set(data, HEADER);
    this.child.stdin.write(frame);
    return true;
  }

  /** Last CONFIG written; the process reads frames in order, so later offers gather with it. */
  private stun: RtcStunUrl | undefined;

  /** The environment's ICE servers for offers written after this; live peers keep theirs. */
  configure(stun: RtcStunUrl | undefined) {
    this.stun = stun;
    const config = {
      iceServers: stun === undefined ? [] : [{ urls: [stun] }],
      stunTimeoutMs: STUN_TIMEOUT_MS,
    };
    this.write(T_CONFIG, 0, CH_PEER, JSON.stringify(config));
  }

  offer(sdp: string, flags: number): SidecarPeer {
    const id = this.nextPeer;
    this.nextPeer = id === 0xffffffff ? 1 : id + 1;
    const peer = new SidecarPeer(this, id, this.stun);
    this.peers.set(id, peer);
    const sdpBytes = Buffer.from(sdp, "utf8");
    const payload = Buffer.allocUnsafe(1 + sdpBytes.length);
    payload.writeUInt8(flags, 0);
    payload.set(sdpBytes, 1);
    if (!this.write(T_OFFER, id, CH_PEER, payload)) this.end(peer);
    return peer;
  }

  /** Closes stdin, so the process ends every peer and exits; kills it after a grace period. */
  stop = Effect.suspend(() => {
    this.stopping = true;
    this.child.stdin.end();
    return Deferred.await(this.ended).pipe(
      Effect.timeoutOrElse({
        duration: STOP_GRACE,
        orElse: () =>
          Effect.suspend(() => {
            this.kill();
            return Deferred.await(this.ended);
          }),
      }),
      Effect.asVoid,
    );
  });

  kill() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill("SIGKILL");
    }
  }

  private end(peer: SidecarPeer) {
    this.peers.delete(peer.id);
    peer.end();
  }

  /** The process is gone or can't be trusted: every channel closes, pending answers fail. */
  private die(reason: "exited" | "protocol") {
    if (this.dead) return;
    this.dead = true;
    this.endedMillis = this.clock.currentTimeMillisUnsafe();
    if (reason === "protocol") this.kill();
    Deferred.doneUnsafe(this.hello, Effect.fail(reason === "protocol" ? "protocol" : "exited"));
    const peers = [...this.peers.values()];
    this.peers.clear();
    for (const peer of peers) peer.end();
    Deferred.doneUnsafe(
      this.ended,
      Effect.succeed(
        this.stopping && reason === "exited" && this.child.exitCode === 0
          ? { _tag: "Stopped" }
          : {
              _tag: "Crashed",
              reason,
              exitCode: this.child.exitCode,
              signal: this.child.signalCode,
              stderr: this.stderrTail.toString("utf8"),
            },
      ),
    );
  }

  /** Splits stdout into frames, copying only a frame that spans chunks. */
  private read(chunk: Buffer) {
    if (this.dead) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size >= 4 && !this.dead) {
      let head = this.chunks[0]!;
      if (head.length < 4) {
        head = Buffer.concat(this.chunks, this.size);
        this.chunks = [head];
      }
      const length = head.readUInt32BE(0);
      if (length < HEADER - 4 || length > HEADER - 4 + MAX_PAYLOAD) return this.die("protocol");
      const total = 4 + length;
      if (this.size < total) return;
      if (head.length < total) {
        head = Buffer.concat(this.chunks, this.size);
        this.chunks = [head];
      }
      const type = head.readUInt8(4);
      const peer = head.readUInt32BE(5);
      const channel = head.readUInt8(9);
      const payload = head.subarray(HEADER, total);
      const rest = head.subarray(total);
      this.chunks.shift();
      if (rest.length > 0) this.chunks.unshift(rest);
      this.size -= total;
      if (!this.handle(type, peer, channel, payload)) return this.die("protocol");
    }
  }

  /** Applies one frame; false for anything the protocol does not allow. */
  private handle(type: number, id: number, channelId: number, payload: Buffer): boolean {
    if (id === 0) {
      if (
        type !== T_HELLO ||
        channelId !== CH_PEER ||
        payload.length !== 4 ||
        Deferred.isDoneUnsafe(this.hello)
      ) {
        return false;
      }
      const version = payload.readUInt32BE(0);
      if (version !== PROTOCOL_VERSION) {
        Deferred.doneUnsafe(this.hello, Effect.fail(`version_${version}`));
        this.die("protocol");
        return true;
      }
      Deferred.doneUnsafe(this.hello, Effect.void);
      return true;
    }
    const peer = this.peers.get(id);
    if (peer === undefined) return false;
    if (channelId === CH_PEER) {
      switch (type) {
        case T_ANSWER:
          return Deferred.doneUnsafe(peer.answered, Effect.succeed(payload.toString("utf8")));
        case T_ERROR:
          if (payload.length !== 1) return false;
          this.end(peer);
          return true;
        case T_CLOSED:
          if (payload.length !== 1) return false;
          peer.failed = payload.readUInt8(0) === CLOSED_FAILED;
          this.end(peer);
          return true;
        default:
          return false;
      }
    }
    const channel = peer.channel(channelId);
    if (channel === undefined) return false;
    switch (type) {
      case T_OPEN:
        if (payload.length !== 0 || channel.sawOpen) return false;
        channel.onOpen();
        return true;
      case T_MSG_STR:
      case T_MSG_BIN:
        if (!channel.sawOpen) return false;
        channel.onMessage(
          type === T_MSG_STR ? payload.toString("utf8") : new Uint8Array(payload).buffer,
        );
        return true;
      case T_DRAINED:
        return payload.length === 8 && channel.onDrained(Number(payload.readBigUInt64BE(0)));
      case T_CLOSED:
        if (payload.length !== 1) return false;
        channel.end();
        return true;
      default:
        return false;
    }
  }
}

/** What finding, downloading and checking the sidecar takes. */
type RtcPeerServices = FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | Digest.Digest;

/** Options only tests set. */
interface RtcPeersOptions {
  /**
   * Passes `--test-loopback` (loopback candidates in answers). Never in production; the SDP filters
   * here still drop loopback candidates both ways.
   */
  readonly testLoopback?: boolean;
  /** A `true` starts the process and keeps it running; a `false` stops it. */
  readonly wanted: Stream.Stream<boolean>;
  /** The environment's STUN server; none until the first. */
  readonly stun: Stream.Stream<RtcStunUrl | undefined>;
  /** Undefined on an OS or architecture with no sidecar build. */
  readonly locate: Effect.Effect<string, SpawnFailure> | undefined;
}

const makeWith = Effect.fn("RtcPeers.make")(function* (options: RtcPeersOptions) {
  const clock = yield* Clock.Clock;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let current: Sidecar | undefined;
  let wanted = true;
  let stun: RtcStunUrl | undefined;
  /** Spawns and crashes in a row. */
  let failures = 0;
  let retryAtMillis = 0;
  let spawnFailed = false;
  /**
   * True while the supervisor finds the sidecar (which can mean downloading it) until its spawn
   * holds the lock, so an offer in between fails as unavailable, not failed.
   */
  let locating = false;
  /** See `RtcTransportState`. */
  let starting = false;
  /** Processes in a row that died before `HEALTHY_MS`. */
  let earlyCrashes = 0;
  const transport = yield* SubscriptionRef.make<RtcTransportState>("ok");
  const supervisor = yield* FiberHandle.make<void, never>();

  const publishHealth = Effect.suspend(() =>
    SubscriptionRef.set(
      transport,
      spawnFailed || earlyCrashes >= CRASH_LOOP ? "unavailable" : starting ? "starting" : "ok",
    ),
  );

  const backOff = (now: number) => {
    failures += 1;
    retryAtMillis =
      now +
      Math.min(RESPAWN_BACKOFF_MAX_MS, RESPAWN_BACKOFF_MIN_MS * 2 ** Math.min(failures - 1, 10));
  };

  const logCrash = (sidecar: Sidecar) =>
    Deferred.await(sidecar.ended).pipe(
      Effect.flatMap((end) =>
        end._tag === "Stopped"
          ? Effect.void
          : Effect.logWarning("RTC peer process ended; its channels closed", {
              reason: end.reason,
              exitCode: end.exitCode,
              signal: end.signal,
              stderr: end.stderr,
            }),
      ),
    );

  /** Starts a process and stores it as `current`, so a started process is always one `stop` sees. */
  const spawn = (path: string) =>
    // Only the HELLO wait is interruptible, so a spawned child is always killed or stored.
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const child = yield* Effect.try({
          // No inherited environment (no secrets) and `/` as cwd. GOMAXPROCS=2 caps the Go
          // scheduler, so a paired device flooding its channel can use at most ~2 cores.
          try: () =>
            NodeChildProcess.spawn(path, options.testLoopback ? ["--test-loopback"] : [], {
              cwd: "/",
              env: { GOMAXPROCS: "2" },
              stdio: ["pipe", "pipe", "pipe"],
            }),
          catch: errnoCode,
        });
        const sidecar = new Sidecar(child, clock);
        yield* restore(
          Deferred.await(sidecar.hello).pipe(
            Effect.timeoutOrElse({
              duration: HELLO_TIMEOUT,
              orElse: () => Effect.fail<SpawnFailure>("hello_timeout"),
            }),
          ),
        ).pipe(
          // Also when interrupted: RTC turned off while the process was starting.
          Effect.onError(() => Effect.sync(() => sidecar.kill())),
        );
        // Before any offer: one can only reach the process once it is `current`.
        sidecar.configure(stun);
        current = sidecar;
        spawnFailed = false;
        starting = false;
        yield* publishHealth;
        yield* Effect.forkIn(logCrash(sidecar), layerScope);
        return sidecar;
      }),
    );

  /** Why an offer finds no process: still being found or downloaded, or not starting. */
  const refused = Effect.gen(function* () {
    return yield* new RtcPeerError({
      stage: "answer",
      reason:
        locating || (yield* SubscriptionRef.get(transport)) !== "ok" ? "unavailable" : "failed",
    });
  });

  /**
   * The running process, or undefined when one may be started now. Whoever first sees a process
   * dead counts it toward the backoff.
   */
  const settle = Semaphore.withPermit(
    lock,
    Effect.gen(function* () {
      if (current?.alive) return current;
      if (current !== undefined) {
        // It crashed (a stop clears `current` first). One that ran a while starts the backoff over.
        if (current.endedMillis - current.startedMillis >= HEALTHY_MS) {
          failures = 0;
          earlyCrashes = 0;
        } else {
          earlyCrashes += 1;
          if (earlyCrashes === CRASH_LOOP) {
            yield* Effect.logWarning("RTC peer process keeps crashing; offers are dropped");
          }
        }
        backOff(current.endedMillis);
        current = undefined;
        yield* publishHealth;
      }
      if (!wanted) return yield* new RtcPeerError({ stage: "answer", reason: "closed" });
      if (clock.currentTimeMillisUnsafe() < retryAtMillis) return yield* refused;
      return undefined;
    }),
  );

  const startFailed = Effect.fn("RtcPeers.startFailed")(function* (failure: SpawnFailure) {
    backOff(clock.currentTimeMillisUnsafe());
    // Retried in the background while RTC is on: only the first failure in a row is logged.
    if (!spawnFailed) {
      yield* Effect.logWarning("RTC peer process could not start; offers are dropped", {
        failure,
      });
    }
    spawnFailed = true;
    starting = false;
    yield* publishHealth;
    return yield* new RtcPeerError({ stage: "answer", reason: "unavailable" });
  });

  /** Only the supervisor starts processes, so only it ever waits on a download. */
  const start = Effect.gen(function* () {
    const running = yield* settle;
    if (running !== undefined) return running;
    const { locate } = options;
    if (locate === undefined) {
      yield* Effect.logWarning(
        "RTC needs a Linux server (x64 or arm64); encrypted connections are off",
      );
      return yield* new RtcPeerError({ stage: "answer", reason: "unavailable" });
    }
    // Outside the lock and with no overall cap: a slow link must be able to finish the download.
    locating = true;
    return yield* Effect.gen(function* () {
      const located = yield* Effect.result(locate);
      if (located._tag === "Failure") return yield* startFailed(located.failure);
      return yield* Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          locating = false;
          if (!wanted) return yield* new RtcPeerError({ stage: "answer", reason: "closed" });
          const spawned = yield* Effect.result(spawn(located.success));
          if (spawned._tag === "Failure") return yield* startFailed(spawned.failure);
          return spawned.success;
        }),
      );
    }).pipe(Effect.ensuring(Effect.sync(() => (locating = false))));
  });

  /** What an offer uses: the running process, never one it has to wait to find or download. */
  const acquire = settle.pipe(
    Effect.filterOrElse(
      (sidecar): sidecar is Sidecar => sidecar !== undefined,
      () => refused,
    ),
  );

  /**
   * Keeps a process running while RTC is wanted, so the status is right before any offer: a
   * failed spawn or a crash is retried once its backoff has passed.
   */
  const supervise = Effect.gen(function* () {
    for (;;) {
      const acquired = yield* Effect.result(start).pipe(
        // A defect must not end the retries; interruption (RTC off) still does.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logError("RTC peer supervisor failed; retrying", cause).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  spawnFailed = true;
                  starting = false;
                  return publishHealth;
                }),
              ),
              Effect.andThen(Effect.sleep(Duration.millis(RESPAWN_BACKOFF_MAX_MS))),
              Effect.as(undefined),
            ),
        ),
      );
      if (acquired === undefined) continue;
      if (acquired._tag === "Success") {
        const sidecar = acquired.success;
        const healthyIn = sidecar.startedMillis + HEALTHY_MS - clock.currentTimeMillisUnsafe();
        const ended = yield* Deferred.await(sidecar.ended).pipe(
          Effect.timeoutOption(Duration.millis(Math.max(0, healthyIn))),
        );
        if (Option.isNone(ended)) {
          earlyCrashes = 0;
          yield* publishHealth;
          yield* Deferred.await(sidecar.ended);
        }
        continue;
      }
      // Nothing to retry where no sidecar exists; offers still fail fast as unavailable.
      if (acquired.failure.reason === "closed" || options.locate === undefined) return;
      yield* Effect.sleep(
        Duration.millis(Math.max(0, retryAtMillis - clock.currentTimeMillisUnsafe())),
      );
    }
  });

  const stop = Effect.suspend(() => {
    wanted = false;
    return FiberHandle.clear(supervisor);
  }).pipe(
    Effect.andThen(
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          const sidecar = current;
          current = undefined;
          failures = 0;
          retryAtMillis = 0;
          spawnFailed = false;
          starting = false;
          earlyCrashes = 0;
          return publishHealth.pipe(
            Effect.andThen(sidecar === undefined ? Effect.void : sidecar.stop),
          );
        }),
      ),
    ),
  );

  yield* options.stun.pipe(
    Stream.changes,
    Stream.runForEach((next) =>
      Effect.sync(() => {
        stun = next;
        if (current?.alive) current.configure(next);
      }),
    ),
    // Ahead of `wanted`, so the first process already starts with the initial value.
    Effect.forkIn(layerScope, { startImmediately: true }),
  );
  yield* options.wanted.pipe(
    Stream.changes,
    Stream.runForEach((next) => {
      if (!next) return stop;
      wanted = true;
      starting = options.locate !== undefined;
      // No build for this platform: `unavailable` from the start, never a moment of `ok`.
      spawnFailed = options.locate === undefined;
      return publishHealth.pipe(
        Effect.andThen(FiberHandle.run(supervisor, supervise, { onlyIfMissing: true })),
        Effect.asVoid,
      );
    }),
    // Started at once, so an initial `true` sets `starting` before an offer can see "ok". Offers
    // never wait for the first start: `locating` and `starting` make them fail as unavailable.
    Effect.forkIn(layerScope, { startImmediately: true }),
  );
  yield* Effect.addFinalizer(() => stop);

  /** Closes the "rpc" socket once the peer has received nothing for `IDLE_TIMEOUT`. */
  const closeWhenIdle = Effect.fn("RtcPeers.closeWhenIdle")(function* (
    peer: SidecarPeer,
    socket: DataChannelWebSocket,
  ) {
    const idleNanos = Duration.toNanosUnsafe(IDLE_TIMEOUT);
    while (peer.rpc.readyState === "open") {
      const remaining = peer.lastReceivedNanos + idleNanos - clock.monotonicTimeNanosUnsafe();
      if (remaining <= 0n) {
        yield* Effect.logDebug("RTC peer closed an idle peer");
        socket.close(1001, "idle");
        return;
      }
      yield* Effect.sleep(Duration.nanos(remaining));
    }
  });

  const answer: RtcPeers["Service"]["answer"] = Effect.fn("RtcPeers.answer")(
    function* (offerSdp, answerOptions) {
      const sidecar = yield* acquire;
      // Same ranking as the client's, capped: a paired device picks the addresses this peer checks.
      const offer = filterCandidates(offerSdp, { count: RTC_MAX_REMOTE_CANDIDATES });
      const flags = answerOptions?.mdns === "off" ? OFFER_NO_MDNS : 0;
      const peer = yield* Effect.acquireRelease(
        Effect.sync(() => sidecar.offer(offer, flags)),
        (peer) => Effect.sync(() => peer.close()),
      );
      // Wrapped now, not once `opened` resumes a fiber: the client's first frame can follow `open`
      // in the same read, and the socket holds frames until `/ws` subscribes.
      const socket = new DataChannelWebSocket(peer.rpc);
      const opened = yield* Deferred.make<DataChannelWebSocket, RtcPeerError>();
      socket.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.succeed(socket)));
      socket.addEventListener("close", () =>
        Deferred.doneUnsafe(
          opened,
          Effect.fail(
            new RtcPeerError({ stage: "connect", reason: peer.failed ? "failed" : "closed" }),
          ),
        ),
      );
      const answerSdp = yield* Deferred.await(peer.answered).pipe(
        Effect.timeoutOrElse({
          duration: GATHER_TIMEOUT,
          orElse: () => Effect.fail(new RtcPeerError({ stage: "answer", reason: "timeout" })),
        }),
      );
      yield* Deferred.await(opened).pipe(
        Effect.andThen(closeWhenIdle(peer, socket)),
        Effect.ignore,
        Effect.forkScoped,
      );
      return {
        answerSdp,
        stun: peer.stun,
        channel: Deferred.await(opened).pipe(
          Effect.timeoutOrElse({
            duration: CONNECT_TIMEOUT,
            orElse: () => Effect.fail(new RtcPeerError({ stage: "connect", reason: "timeout" })),
          }),
        ),
        http: peer.http,
      } satisfies RtcPeer;
    },
  );

  return RtcPeers.of({
    answer,
    transport: SubscriptionRef.changes(transport).pipe(Stream.changes),
    unsupported: options.locate === undefined,
  });
});

/** The process runs while RTC is on with complete signaling settings. */
export const layer = Layer.effect(
  RtcPeers,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    // One subscription per consumer: a subscription's stream hands each change to one reader.
    const current = Effect.fnUntraced(function* () {
      const changes = yield* settings.subscribeChanges;
      const initial = yield* settings.getSettings.pipe(Effect.option);
      return Stream.concat(
        Option.isSome(initial) ? Stream.make(initial.value) : Stream.empty,
        changes,
      );
    });
    const path = yield* Path.Path;
    const downloadTo = path.join((yield* ServerConfig.ServerConfig).baseDir, "rtc");
    return yield* makeWith({
      wanted: (yield* current()).pipe(Stream.map(hasRtcSignalingSettings)),
      stun: (yield* current()).pipe(Stream.map(rtcStunUrlOf)),
      locate: yield* rtcPeerLocator(downloadTo),
    });
  }),
);

/**
 * For tests: the process is wanted for the layer's lifetime unless `wanted` says otherwise. It
 * never downloads: `locate`, else `F10_RTC_PEER_PATH`, else `vp run rtc:peer`'s sidecar.
 */
export const layerTest = (
  options: {
    readonly testLoopback?: boolean;
    readonly wanted?: Stream.Stream<boolean>;
    /** None unless given. */
    readonly stun?: Stream.Stream<RtcStunUrl | undefined>;
    /** Stands in for finding the sidecar, such as a slow download. */
    readonly locate?: Effect.Effect<string, SpawnFailure>;
  } = {},
) =>
  Layer.effect(
    RtcPeers,
    Effect.gen(function* () {
      return yield* makeWith({
        ...options,
        wanted: options.wanted ?? Stream.make(true),
        stun: options.stun ?? Stream.empty,
        locate: options.locate ?? (yield* rtcPeerLocator(undefined)),
      });
    }),
  );
