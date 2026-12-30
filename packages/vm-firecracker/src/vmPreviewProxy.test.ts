import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { VmId, type VmReachableHosts } from "@t3tools/contracts/vm";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { VmRuntime } from "./VmRuntime.ts";
import * as VmRuntimeFake from "./VmRuntimeFake.ts";
import { servePreview } from "./vmPreviewProxy.ts";

const vmId = VmId.make("vm-1");
const SUCCEEDED = 0;
const BLOCKED = 4;
const NOT_LISTENING = 5;

/** One SOCKS CONNECT with the host as a name, which is how Chrome sends addresses too. */
const connect = Effect.fnUntraced(function* (port: number, hostname: string, target: number) {
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => NodeNet.connect(port, "127.0.0.1")),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  const reply = yield* Deferred.make<number>();
  const closed = yield* Deferred.make<void>();
  let received = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    received = Buffer.concat([received, chunk]);
    if (received.length >= 12) Deferred.doneUnsafe(reply, Effect.succeed(received[3]!));
  });
  socket.once("close", () => {
    Deferred.doneUnsafe(reply, Effect.succeed(-1));
    Deferred.doneUnsafe(closed, Effect.void);
  });
  const port16 = Buffer.alloc(2);
  port16.writeUInt16BE(target);
  socket.write(
    Buffer.concat([
      Buffer.of(5, 1, 0, 5, 1, 0, 3, hostname.length),
      Buffer.from(hostname, "latin1"),
      port16,
    ]),
  );
  return { reply: Deferred.await(reply), closed: Deferred.await(closed) };
});

/** The guest: port 5173 on IPv4 and 5174 on IPv6 only. Records what is dialed in it. */
const startGuest = Effect.gen(function* () {
  const fake = yield* VmRuntimeFake.FakeVmRuntime;
  const dialed: Array<string> = [];
  yield* (yield* VmRuntime).ensure(vmId);
  yield* Stream.fromQueue(fake.spawned).pipe(
    Stream.runForEach((process) => {
      const address = process.command.at(-1)!;
      dialed.push(address);
      return address === "TCP4:127.0.0.1:5173" || address === "TCP6:[::1]:5174"
        ? process.writeStderr("N starting data transfer loop with FDs [0,1] and [5,5]\n")
        : process.exit(1);
    }),
    Effect.forkScoped,
  );
  return dialed;
});

const layer = VmRuntimeFake.layer().pipe(Layer.provideMerge(NodeServices.layer));

describe("the proxy of a VM's previews", () => {
  it.live("leads loopback into the VM, and every other name through the allowlist", () =>
    Effect.gen(function* () {
      const guest = yield* startGuest;
      const upstream = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer(() => {});
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      );
      const dialed: Array<string> = [];
      const hosts = yield* Ref.make<VmReachableHosts>({
        allowlist: ["allowed.example", "lan.example", "*.t3.internal", "*.held.example"],
        downloadHosts: [{ host: "npm.held.example" }],
      });
      const refused: Array<string> = [];
      const proxy = yield* servePreview({
        vmId,
        hosts: Ref.get(hosts),
        onDownloadOnly: (hostname) => Effect.sync(() => void refused.push(hostname)),
        lookup: (hostname) =>
          Effect.succeed([
            { address: hostname === "lan.example" ? "192.168.1.1" : "93.184.216.34", family: 4 },
          ]),
        dial: ({ hostname }) => {
          dialed.push(hostname);
          return NodeNet.connect((upstream.address() as NodeNet.AddressInfo).port, "127.0.0.1");
        },
      });

      for (const [hostname, port, expected] of [
        ["localhost", 5173, SUCCEEDED],
        ["LOCALHOST.", 5173, SUCCEEDED],
        ["app.localhost", 5173, SUCCEEDED],
        ["127.0.0.1", 5173, SUCCEEDED],
        ["127.9.9.9", 5173, SUCCEEDED],
        ["0.0.0.0", 5173, SUCCEEDED],
        ["::1", 5174, SUCCEEDED],
        ["::ffff:7f00:1", 5173, SUCCEEDED],
        ["localhost", 9, NOT_LISTENING],
        // The guest's own way out, which would answer with what only the guest may have.
        ["localhost", 3128, BLOCKED],
        ["::1", 80, BLOCKED],
        ["allowed.example", 80, BLOCKED],
        ["other.example", 443, BLOCKED],
        ["lan.example", 443, BLOCKED],
        ["npm.held.example", 443, BLOCKED],
        ["www.held.example", 443, BLOCKED],
        ["api.t3.internal", 443, BLOCKED],
        ["93.184.216.34", 443, BLOCKED],
        ["192.168.1.1", 443, BLOCKED],
        ["::ffff:192.168.1.1", 443, BLOCKED],
        ["localhost.example", 5173, BLOCKED],
        ["allowed.example:443\u0000", 443, BLOCKED],
      ] as const) {
        const { reply } = yield* connect(proxy.port, hostname, port);
        assert.equal(yield* reply, expected, `${hostname}:${port}`);
      }
      assert.deepEqual([...new Set(guest)].toSorted(), [
        "TCP4:127.0.0.1:5173",
        "TCP4:127.0.0.1:5174",
        "TCP4:127.0.0.1:9",
        "TCP6:[::1]:5174",
        "TCP6:[::1]:9",
      ]);
      assert.deepEqual(dialed, []);
      assert.deepEqual(refused, ["npm.held.example", "www.held.example"]);

      // An open connection ends once the host is download only.
      const open = yield* connect(proxy.port, "allowed.example", 443);
      assert.equal(yield* open.reply, SUCCEEDED);
      yield* Ref.update(hosts, (current) => ({
        ...current,
        downloadHosts: [{ host: "allowed.example" }],
      }));
      yield* proxy.recheck;
      yield* open.closed;
      assert.equal(yield* (yield* connect(proxy.port, "allowed.example", 443)).reply, BLOCKED);
      assert.deepEqual(dialed, ["allowed.example"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("holds nothing in the VM while asleep, and never boots a stopped one", () =>
    Effect.gen(function* () {
      yield* startGuest;
      const runtime = yield* VmRuntime;
      const proxy = yield* servePreview({
        vmId,
        hosts: Effect.succeed({ allowlist: [], downloadHosts: [] }),
      });
      const open = yield* connect(proxy.port, "localhost", 5173);
      assert.equal(yield* open.reply, SUCCEEDED);
      yield* proxy.setAwake(false);
      yield* open.closed;
      assert.equal(yield* (yield* connect(proxy.port, "localhost", 5173)).reply, -1);

      yield* proxy.setAwake(true);
      assert.equal(yield* (yield* connect(proxy.port, "localhost", 5173)).reply, SUCCEEDED);

      yield* runtime.stop(vmId);
      assert.equal(yield* (yield* connect(proxy.port, "localhost", 5173)).reply, NOT_LISTENING);
      const state = yield* runtime.state(vmId).pipe(Stream.runHead);
      assert.equal(state._tag === "Some" && state.value.status, "stopped");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
