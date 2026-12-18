// Runs the real f10-rtc-peer sidecar against its Go test peer, which plays the browser.
// oxlint-disable effecttsgo/node-builtin-import -- The test peer and a PID-recording wrapper are plain subprocesses and files.
import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { DEV_RTC_PEER, DEV_RTC_TEST_PEER } from "@t3tools/host-files/manifest";

import type { RtcStunUrl } from "@t3tools/contracts";

import * as RtcPeers from "./RtcPeers.ts";

const SIDECAR = process.env.F10_RTC_PEER_PATH || NodeURL.fileURLToPath(DEV_RTC_PEER);
const TEST_PEER =
  process.env.F10_RTC_PEER_TESTPEER_PATH || NodeURL.fileURLToPath(DEV_RTC_TEST_PEER);
const MISSING =
  "RtcPeers.test.ts runs the f10-rtc-peer sidecar and its test peer. Run `vp run rtc:peer` (the " +
  "test peer needs Nix), or set F10_RTC_PEER_PATH and F10_RTC_PEER_TESTPEER_PATH to the two binaries.";

const requireBinaries = Effect.sync(() => {
  for (const path of [SIDECAR, TEST_PEER]) {
    if (path === "" || !NodeFS.existsSync(path)) throw new Error(MISSING);
  }
});

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** The browser's side: one Pion peer driven over stdin, one event per stdout line. */
const startTestPeer = Effect.fn("startTestPeer")(function* (flags: ReadonlyArray<string> = []) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(TEST_PEER, flags, { stdio: ["pipe", "pipe", "inherit"] }),
    ),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );
  const lines = yield* Queue.unbounded<string>();
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) =>
    Queue.offerUnsafe(lines, line),
  );
  /** The next event starting with `prefix`, skipping others; a test peer error fails. */
  const next = Effect.fn("TestPeer.next")(function* (prefix: string) {
    for (;;) {
      const line = yield* Queue.take(lines);
      if (line.startsWith("error ")) return yield* Effect.die(new Error(`test peer: ${line}`));
      if (line.startsWith(prefix)) return line.slice(prefix.length);
    }
  });
  const command = (line: string) => Effect.sync(() => child.stdin.write(`${line}\n`));
  const offer = Buffer.from(yield* next("offer "), "base64").toString("utf8");
  return { offer, next, command };
});

/** Answers the test peer's offer and waits for the channel. */
const connect = Effect.fn("connect")(function* (
  flags: ReadonlyArray<string> = [],
  options?: RtcPeers.RtcAnswerOptions,
) {
  const peers = yield* RtcPeers.RtcPeers;
  const testPeer = yield* startTestPeer(flags);
  const peer = yield* peers.answer(testPeer.offer, options);
  yield* testPeer.command(`answer ${b64(peer.answerSdp)}`);
  return { testPeer, peer };
});

const closed = (socket: DataChannelWebSocket) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    socket.addEventListener("close", () => Deferred.doneUnsafe(done, Effect.void));
    return done;
  });

/** The layer spawns the sidecar as it starts, and an offer may respawn it in the caller's context. */
const peersWith = (sidecarPath: string, options: Parameters<typeof RtcPeers.layerTest>[0] = {}) =>
  RtcPeers.layerTest(options).pipe(
    Layer.provideMerge(
      ConfigProvider.layer(ConfigProvider.fromEnvRecord({ F10_RTC_PEER_PATH: sidecarPath })),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  );

/** A temporary directory with an executable `f10-rtc-peer` script. */
const scriptedSidecar = Effect.fn("scriptedSidecar")(function* (body: (dir: string) => string) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "f10-rtc-peer-test-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const path = NodePath.join(dir, "f10-rtc-peer");
  NodeFS.writeFileSync(path, `#!/bin/sh\n${body(dir)}\n`, { mode: 0o700 });
  return { dir, path };
});

/** Answers every STUN Binding request on 127.0.0.1 with `mapped` as XOR-MAPPED-ADDRESS. */
const stunServer = Effect.fn("stunServer")(function* (mapped: {
  readonly address: string;
  readonly port: number;
}) {
  const socket = yield* Effect.acquireRelease(
    Effect.callback<NodeDgram.Socket>((resume) => {
      const socket = NodeDgram.createSocket("udp4");
      socket.bind(0, "127.0.0.1", () => resume(Effect.succeed(socket)));
    }),
    (socket) => Effect.sync(() => socket.close()),
  );
  const cookie = 0x2112a442;
  socket.on("message", (request, from) => {
    if (request.length < 20 || request.readUInt16BE(0) !== 0x0001) return;
    const response = Buffer.alloc(32);
    response.writeUInt16BE(0x0101, 0);
    response.writeUInt16BE(12, 2);
    request.copy(response, 4, 4, 20);
    response.writeUInt16BE(0x0020, 20);
    response.writeUInt16BE(8, 22);
    response.writeUInt16BE(0x0001, 24);
    response.writeUInt16BE(mapped.port ^ (cookie >>> 16), 26);
    const ip = mapped.address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
    response.writeUInt32BE((ip ^ cookie) >>> 0, 28);
    socket.send(response, from.port, from.address);
  });
  return socket.address().port;
});

const withPeers = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  requireBinaries.pipe(Effect.andThen(effect), Effect.scoped, Effect.provide(peersWith(SIDECAR)));

describe("RtcPeers over the Pion sidecar", () => {
  it.effect("answers, opens, and keeps the frame a client sends on open", () =>
    withPeers(
      Effect.gen(function* () {
        const { testPeer, peer } = yield* connect(["-early", "hello-early"]);
        assert.isTrue(
          peer.answerSdp
            .split("\r\n")
            .filter((line) => line.startsWith("a=candidate:"))
            .every((line) => line.split(" ")[1] === "1"),
        );
        assert.include(peer.answerSdp, "a=max-message-size:262144");
        const socket = yield* peer.channel;
        yield* testPeer.next("open");
        // Subscribed after `open` has been dispatched, as `/ws` does once it authenticates.
        const first = yield* Deferred.make<unknown>();
        socket.addEventListener("message", (event: Event) =>
          Deferred.doneUnsafe(first, Effect.succeed((event as MessageEvent).data)),
        );
        assert.strictEqual(yield* Deferred.await(first), "hello-early");
        socket.send("pong");
        assert.strictEqual(yield* testPeer.next("msg-str "), b64("pong"));
      }),
    ),
  );

  it.effect("answers with the STUN server set when it offered; a change keeps live peers", () =>
    Effect.gen(function* () {
      yield* requireBinaries;
      const port = yield* stunServer({ address: "203.0.113.5", port: 40_000 });
      const stun = yield* SubscriptionRef.make<RtcStunUrl | undefined>(undefined);
      yield* Effect.gen(function* () {
        const before = yield* connect();
        assert.isUndefined(before.peer.stun);
        assert.notInclude(before.peer.answerSdp, "typ srflx");
        const live = yield* before.peer.channel;

        const url = `stun:127.0.0.1:${port}`;
        yield* SubscriptionRef.set(stun, url);
        // Spawning the test peer and reading its offer lets the change reach the process.
        const after = yield* connect();
        assert.strictEqual(after.peer.stun, url);
        assert.include(after.peer.answerSdp, " 203.0.113.5 40000 typ srflx");
        yield* after.peer.channel;

        live.send("still here");
        assert.strictEqual(yield* before.testPeer.next("msg-str "), b64("still here"));
      }).pipe(
        Effect.scoped,
        Effect.provide(peersWith(SIDECAR, { stun: SubscriptionRef.changes(stun) })),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("moves bulk data both ways with backpressure, with mDNS off", () =>
    withPeers(
      Effect.gen(function* () {
        // A flag the sidecar did not accept would end every peer as a protocol error.
        const { testPeer, peer } = yield* connect([], { mdns: "off" });
        const socket = yield* peer.channel;

        const outbound = 4 * 1024 * 1024;
        const parts = outbound / (16 * 1024);
        // Every part but the last carries a one-byte continuation prefix.
        yield* testPeer.command(`expect ${outbound + parts - 1}`);
        // Sending stops at 1 MiB buffered, so all of it arrives only if DRAINED resumes it.
        socket.send("x".repeat(outbound));
        yield* testPeer.next("received ");

        const inbound = 8 * 1024 * 1024;
        let received = 0;
        const all = yield* Deferred.make<void>();
        socket.addEventListener("message", (event: Event) => {
          received += String((event as MessageEvent).data).length;
          if (received >= inbound) Deferred.doneUnsafe(all, Effect.void);
        });
        yield* testPeer.command(`bulk ${inbound} ${16 * 1024}`);
        yield* Deferred.await(all);
        assert.strictEqual(received, inbound);
      }),
    ),
  );

  it.effect("never opens a channel whose DTLS fingerprint does not match the offer", () =>
    withPeers(
      Effect.gen(function* () {
        const { peer } = yield* connect(["-tamper-offer"]);
        const error = yield* Effect.flip(peer.channel);
        assert.deepStrictEqual([error.stage, error.reason], ["connect", "failed"]);
      }),
    ),
  );

  it.effect("closes channels when the sidecar dies, and respawns after the backoff", () =>
    Effect.gen(function* () {
      yield* requireBinaries;
      const { dir, path: wrapper } = yield* scriptedSidecar(
        (dir) => `echo $$ > '${dir}/pid'\nexec '${SIDECAR}' "$@"`,
      );
      const pidFile = NodePath.join(dir, "pid");
      yield* Effect.gen(function* () {
        const peers = yield* RtcPeers.RtcPeers;
        const { peer } = yield* connect();
        const socket = yield* peer.channel;
        const socketClosed = yield* closed(socket);
        // The wrapper execs the sidecar, so this is the sidecar's own PID.
        process.kill(Number(NodeFS.readFileSync(pidFile, "utf8")), "SIGKILL");
        yield* Deferred.await(socketClosed);

        const early = yield* startTestPeer();
        const refused = yield* Effect.flip(peers.answer(early.offer));
        assert.deepStrictEqual([refused.stage, refused.reason], ["answer", "failed"]);
        yield* TestClock.adjust("1 second");
        const again = yield* connect(["-early", "back"]);
        yield* again.peer.channel;
        yield* again.testPeer.next("open");
      }).pipe(Effect.scoped, Effect.provide(peersWith(wrapper)));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "opens the http channel beside rpc, carries binary both ways, and closes with the peer",
    () =>
      withPeers(
        Effect.gen(function* () {
          const testPeer = yield* startTestPeer(["-http"]);
          yield* Effect.gen(function* () {
            const peers = yield* RtcPeers.RtcPeers;
            const peer = yield* peers.answer(testPeer.offer);
            const http = peer.http;
            const opened = yield* Deferred.make<void>();
            const received = yield* Deferred.make<unknown>();
            http.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.void));
            http.addEventListener("message", (event) =>
              Deferred.doneUnsafe(received, Effect.succeed((event as MessageEvent).data)),
            );
            yield* testPeer.command(`answer ${b64(peer.answerSdp)}`);
            yield* peer.channel;
            yield* Deferred.await(opened);
            yield* testPeer.next("http-open");
            yield* testPeer.command(`http-send-bin ${b64("request")}`);
            const data = yield* Deferred.await(received);
            assert.instanceOf(data, ArrayBuffer);
            assert.strictEqual(Buffer.from(data as ArrayBuffer).toString("utf8"), "request");
            http.send(new Uint8Array(Buffer.from("response")));
            assert.strictEqual(yield* testPeer.next("http-msg-bin "), b64("response"));
          }).pipe(Effect.scoped);
          // The peer's scope closed: both channels end, in either order.
          const ended = new Set<string>();
          while (ended.size < 2) {
            const line = yield* testPeer.next("");
            if (line === "closed" || line === "http-closed") ended.add(line);
          }
        }),
      ),
  );

  it.effect("closes a peer that receives nothing on either channel for a minute", () =>
    withPeers(
      Effect.gen(function* () {
        const { testPeer, peer } = yield* connect(["-http"]);
        const socket = yield* peer.channel;
        const socketClosed = yield* closed(socket);
        const received = yield* Queue.unbounded<void>();
        peer.http.addEventListener("message", () => Queue.offerUnsafe(received, undefined));
        yield* testPeer.next("http-open");
        yield* TestClock.adjust("50 seconds");
        // Only the http channel hears from the client: the peer stays up.
        yield* testPeer.command(`http-send-bin ${b64("ping")}`);
        yield* Queue.take(received);
        yield* TestClock.adjust("50 seconds");
        assert.strictEqual(socket.readyState, WebSocket.OPEN);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(socketClosed);
        yield* testPeer.next("closed");
      }),
    ),
  );

  it.effect("reports a sidecar that cannot start as unavailable before any offer", () =>
    Effect.gen(function* () {
      const peers = yield* RtcPeers.RtcPeers;
      yield* peers.transport.pipe(
        Stream.filter((state) => state === "unavailable"),
        Stream.runHead,
      );
      const error = yield* Effect.flip(peers.answer("v=0\r\n"));
      assert.deepStrictEqual([error.stage, error.reason], ["answer", "unavailable"]);
    }).pipe(Effect.scoped, Effect.provide(peersWith("/nonexistent/f10-rtc-peer"))),
  );

  it.effect(
    "on an OS with no sidecar build, RTC is unsupported and offers fail as unavailable",
    () =>
      Effect.gen(function* () {
        const peers = yield* RtcPeers.RtcPeers;
        assert.isTrue(peers.unsupported);
        yield* peers.transport.pipe(
          Stream.filter((state) => state === "unavailable"),
          Stream.runHead,
        );
        const error = yield* Effect.flip(peers.answer("v=0\r\n"));
        assert.deepStrictEqual([error.stage, error.reason], ["answer", "unavailable"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          RtcPeers.layerTest().pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
            Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
            Layer.provide(
              Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "starts as starting while the sidecar is found, refusing offers, and turning off cancels it",
    () =>
      Effect.gen(function* () {
        yield* requireBinaries;
        const located = yield* Deferred.make<string>();
        const locates = yield* Queue.unbounded<"started" | "interrupted">();
        const locate = Queue.offer(locates, "started").pipe(
          Effect.andThen(Deferred.await(located)),
          Effect.onInterrupt(() => Queue.offer(locates, "interrupted")),
        );
        const wanted = yield* SubscriptionRef.make(true);
        const state = (peers: RtcPeers.RtcPeers["Service"]) =>
          Stream.runHead(peers.transport).pipe(Effect.map(Option.getOrThrow));
        yield* Effect.gen(function* () {
          const peers = yield* RtcPeers.RtcPeers;
          assert.strictEqual(yield* Queue.take(locates), "started");
          assert.strictEqual(yield* state(peers), "starting");
          const refused = yield* Effect.flip(peers.answer("v=0\r\n"));
          assert.deepStrictEqual([refused.stage, refused.reason], ["answer", "unavailable"]);

          yield* SubscriptionRef.set(wanted, false);
          assert.strictEqual(yield* Queue.take(locates), "interrupted");
          yield* peers.transport.pipe(
            Stream.filter((next) => next === "ok"),
            Stream.runHead,
          );

          yield* SubscriptionRef.set(wanted, true);
          assert.strictEqual(yield* Queue.take(locates), "started");
          assert.strictEqual(yield* state(peers), "starting");
          yield* Deferred.succeed(located, SIDECAR);
          yield* peers.transport.pipe(
            Stream.filter((next) => next === "ok"),
            Stream.runHead,
          );
          yield* connect();
        }).pipe(
          Effect.scoped,
          Effect.provide(
            RtcPeers.layerTest({ wanted: SubscriptionRef.changes(wanted), locate }).pipe(
              Layer.provide(
                Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto),
              ),
            ),
          ),
        );
      }),
  );

  it.effect("a frame the protocol does not allow ends its peers, and the sidecar respawns", () =>
    Effect.gen(function* () {
      // HELLO, then after CONFIG (48 bytes) and the first offer byte a frame of unknown type 99
      // for peer 1.
      const { dir, path } = yield* scriptedSidecar(
        (dir) =>
          `echo >> '${dir}/spawns'\n` +
          `printf '\\000\\000\\000\\012\\000\\000\\000\\000\\000\\000\\000\\000\\000\\003'\n` +
          `head -c 49 > /dev/null\n` +
          `printf '\\000\\000\\000\\006\\143\\000\\000\\000\\001\\000'\n` +
          `exec cat > /dev/null`,
      );
      const spawns = () => NodeFS.readFileSync(NodePath.join(dir, "spawns"), "utf8").length;
      yield* Effect.gen(function* () {
        const peers = yield* RtcPeers.RtcPeers;
        const first = yield* Effect.flip(peers.answer("v=0\r\n"));
        assert.deepStrictEqual([first.stage, first.reason], ["answer", "failed"]);
        const refused = yield* Effect.flip(peers.answer("v=0\r\n"));
        assert.deepStrictEqual([refused.stage, refused.reason], ["answer", "failed"]);
        assert.strictEqual(spawns(), 1);
        yield* TestClock.adjust("1 second");
        yield* Effect.flip(peers.answer("v=0\r\n"));
        assert.strictEqual(spawns(), 2);
      }).pipe(Effect.scoped, Effect.provide(peersWith(path)));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "kills a process still starting when RTC turns off, and a crash loop is unavailable",
    () =>
      Effect.gen(function* () {
        const HELLO = `printf '\\000\\000\\000\\012\\000\\000\\000\\000\\000\\000\\000\\000\\000\\003'`;
        // The first process signals on a FIFO and never says HELLO; the FIFO reaches EOF when it
        // dies. Later ones say HELLO and exit on the first offer byte, after CONFIG (48 bytes).
        const { dir, path } = yield* scriptedSidecar(
          (dir) =>
            `echo >> '${dir}/spawns'\n` +
            `if [ "$(grep -c '' '${dir}/spawns')" = 1 ]; then\n` +
            `  exec 3> '${dir}/fifo'; echo s >&3; exec sleep 1000\n` +
            `fi\n` +
            `${HELLO}\n` +
            `head -c 49 > /dev/null\n` +
            `exit 1`,
        );
        const fifoPath = NodePath.join(dir, "fifo");
        NodeChildProcess.execFileSync("mkfifo", [fifoPath]);
        const fifo = NodeFS.createReadStream(fifoPath);
        const started = yield* Deferred.make<void>();
        const firstDied = yield* Deferred.make<void>();
        fifo.on("data", () => Deferred.doneUnsafe(started, Effect.void));
        fifo.on("end", () => Deferred.doneUnsafe(firstDied, Effect.void));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            // The stream's open blocks a libuv thread until a writer appears; be that writer.
            try {
              NodeFS.closeSync(
                NodeFS.openSync(fifoPath, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
              );
            } catch {}
            fifo.destroy();
          }),
        );
        const spawns = () => NodeFS.readFileSync(NodePath.join(dir, "spawns"), "utf8").length;
        const wanted = yield* SubscriptionRef.make(true);

        yield* Effect.gen(function* () {
          const peers = yield* RtcPeers.RtcPeers;
          yield* Deferred.await(started);
          yield* SubscriptionRef.set(wanted, false);
          yield* Deferred.await(firstDied);
          assert.strictEqual(spawns(), 1);

          yield* SubscriptionRef.set(wanted, true);
          const crash = Effect.flip(peers.answer("v=0\r\n"));
          assert.strictEqual((yield* crash).reason, "failed");
          assert.strictEqual((yield* crash).reason, "failed");
          yield* TestClock.adjust("1 second");
          yield* crash;
          yield* TestClock.adjust("2 seconds");
          yield* crash;
          yield* peers.transport.pipe(
            Stream.filter((state) => state === "unavailable"),
            Stream.runHead,
          );
          assert.strictEqual((yield* crash).reason, "unavailable");
          assert.strictEqual(spawns(), 4);

          yield* SubscriptionRef.set(wanted, false);
          yield* peers.transport.pipe(
            Stream.filter((state) => state === "ok"),
            Stream.runHead,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(peersWith(path, { wanted: SubscriptionRef.changes(wanted) })),
        );
      }).pipe(Effect.scoped),
  );
});
