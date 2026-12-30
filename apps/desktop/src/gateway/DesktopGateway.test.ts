// oxlint-disable effecttsgo/node-builtin-import -- POSIX joins match the Linux-only gateway.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import {
  DesktopGatewayParent,
  encodeParentFrame,
  gatewayArgs,
  type GatewayStatus,
  isNodeCrashLooping,
  layer,
  makeParentFrameReader,
  MAX_PARENT_FRAME,
  resolveGatewayLaunch,
} from "./DesktopGateway.ts";

const base = {
  platform: "linux" as const,
  isDevelopment: false,
  serverInFlatpakSandbox: false,
  homeDirectory: "/home/u",
  rootDir: "/repo",
  baseDir: "/home/u/.f10",
  stateDir: "/home/u/.f10/userdata",
  env: {},
  join: NodePath.posix.join,
};

describe("resolveGatewayLaunch", () => {
  it("keeps the Flatpak gateway's state beside the app's data, never inside it", () => {
    const data = "/home/u/.var/app/app.f10code.F10Code/data";
    assert.deepEqual(
      resolveGatewayLaunch({
        ...base,
        serverInFlatpakSandbox: true,
        baseDir: `${data}/f10`,
        stateDir: `${data}/f10/userdata`,
        env: { FLATPAK_ID: "app.f10code.F10Code" },
      }),
      {
        binary: "/app/libexec/f10-gateway/f10-gateway",
        stateDir: "/home/u/.var/app/app.f10code.F10Code/gateway",
        nodeStateDir: `${data}/f10/userdata`,
        dev: false,
      },
    );
  });

  it("follows the dev server's state rule and never names the live install's gateway", () => {
    const dev = { ...base, isDevelopment: true };
    assert.deepEqual(resolveGatewayLaunch({ ...dev, stateDir: "/home/u/.f10/dev" }), {
      binary: "/repo/packages/host-files/gateway/result/bin/f10-gateway",
      stateDir: "/home/u/.f10/dev-gateway",
      nodeStateDir: "/home/u/.f10/dev",
      dev: true,
    });
    const explicit = resolveGatewayLaunch({
      ...dev,
      baseDir: "/w/.t3",
      stateDir: "/w/.t3/userdata",
      env: { F10_GATEWAY_BIN: "/g/f10-gateway" },
    });
    assert.deepEqual(explicit, {
      binary: "/g/f10-gateway",
      stateDir: "/w/.t3/gateway",
      nodeStateDir: "/w/.t3/userdata",
      dev: true,
    });
  });

  it("has no gateway off Linux or in a packaged non-Flatpak build", () => {
    assert.isNull(resolveGatewayLaunch({ ...base, platform: "darwin", isDevelopment: true }));
    assert.isNull(resolveGatewayLaunch(base));
  });
});

it("wraps Node in `f10-gateway run`, passing fds 4–7 and keeping 3, 8 and 9 for itself", () => {
  const launch = resolveGatewayLaunch({ ...base, isDevelopment: true, stateDir: "/s/dev" })!;
  assert.deepEqual(
    gatewayArgs(
      { ...launch, stateDir: "/g", nodeStateDir: "/n" },
      {
        executablePath: "/electron",
        args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
      },
    ),
    [
      "run",
      "--dev",
      "--parent-fd",
      "9",
      "--link-fd",
      "8",
      "--bootstrap-fd",
      "3",
      "--pass-fd",
      "4,5,6,7",
      "--state",
      "/g",
      "--node-state",
      "/n",
      "--",
      "/electron",
      "/server/bin.mjs",
      "--bootstrap-fd",
      "3",
    ],
  );
});

describe("parent frames", () => {
  it("splits frames across chunks and refuses an oversized one", () => {
    const read = makeParentFrameReader();
    const two = new Uint8Array([...encodeParentFrame({ a: 1 }), ...encodeParentFrame({ b: 2 })]);
    assert.deepEqual(read(two.subarray(0, 5)), []);
    assert.deepEqual(read(two.subarray(5)), [{ a: 1 }, { b: 2 }]);
    const huge = new Uint8Array(4);
    new DataView(huge.buffer).setUint32(0, MAX_PARENT_FRAME + 1);
    assert.isNull(makeParentFrameReader()(huge));
  });
});

describe("DesktopGatewayParent", () => {
  it.effect("relays signal and bootstrap by id and follows status events", () =>
    Effect.gen(function* () {
      const parent = yield* DesktopGatewayParent;
      const fromGateway = yield* Queue.unbounded<Uint8Array>();
      const toGateway = yield* Queue.unbounded<Uint8Array>();
      const statuses = yield* Queue.unbounded<GatewayStatus>();
      assert.isFalse(yield* parent.attached);
      yield* parent.attach(
        {
          read: Stream.fromQueue(fromGateway),
          write: Sink.forEach((chunk: Uint8Array) => Queue.offer(toGateway, chunk)),
        },
        (status) => Queue.offer(statuses, status).pipe(Effect.asVoid),
      );
      const gateway = makeParentFrameReader();
      const nextRequest = Queue.take(toGateway).pipe(
        Effect.map((chunk) => gateway(chunk)![0] as Record<string, unknown>),
      );

      const signal = yield* parent.signal("f10-in-x", "b64").pipe(Effect.forkScoped);
      const request = yield* nextRequest;
      assert.deepInclude(request, { op: "signal", topic: "f10-in-x", body: "b64" });
      yield* Queue.offer(
        fromGateway,
        encodeParentFrame({
          ev: "status",
          nodeReady: true,
          remote: "off",
          fence: "none",
          warnings: [],
        }),
      );
      yield* Queue.offer(fromGateway, encodeParentFrame({ id: request.id, body: "answer" }));
      assert.equal(yield* Fiber.join(signal), "answer");
      assert.deepInclude(Option.getOrThrow(yield* parent.status), { nodeReady: true });
      assert.deepInclude(yield* Queue.take(statuses), { nodeReady: true });

      const bootstrap = yield* parent.bootstrap("Desk").pipe(Effect.forkScoped);
      const asked = yield* nextRequest;
      assert.deepInclude(asked, { op: "bootstrap", label: "Desk" });
      yield* Queue.offer(fromGateway, encodeParentFrame({ id: asked.id, error: "devices_exist" }));
      assert.deepEqual(yield* Fiber.join(bootstrap), {
        _tag: "Refused",
        error: "devices_exist",
      });

      // Node dies before its HELLO: the window is told why instead of "still starting".
      const crashLoop = {
        ev: "status",
        nodeReady: false,
        remote: "off",
        fence: "flatpak",
        warnings: ["node_crash_loop"],
      } as const;
      yield* Queue.offer(fromGateway, encodeParentFrame(crashLoop));
      assert.isTrue(isNodeCrashLooping(yield* Queue.take(statuses)));
      const refused = yield* parent.bootstrap("Desk").pipe(Effect.forkScoped);
      const notReady = yield* nextRequest;
      yield* Queue.offer(fromGateway, encodeParentFrame({ id: notReady.id, error: "not_ready" }));
      assert.deepEqual(yield* Fiber.join(refused), { _tag: "Refused", error: "node_crash_loop" });

      // A body that makes the frame exactly 4 + MAX_PARENT_FRAME bytes, for the next request's id.
      const fitting = (id: number) =>
        "a".repeat(
          MAX_PARENT_FRAME -
            JSON.stringify({ op: "signal", topic: "f10-in-x", body: "", id }).length,
        );
      const atCap = yield* parent
        .signal("f10-in-x", fitting(Number(asked.id) + 1))
        .pipe(Effect.forkScoped);
      const sent = yield* nextRequest;
      yield* Queue.offer(fromGateway, encodeParentFrame({ id: sent.id, body: "fits" }));
      assert.equal(yield* Fiber.join(atCap), "fits");
      // One byte over the gateway's cap: refused here, so the gateway never sees it and keeps running.
      assert.isNull(yield* parent.signal("f10-in-x", `${fitting(Number(sent.id) + 1)}a`));
      assert.equal(yield* Queue.size(toGateway), 0);
      assert.isTrue(yield* parent.attached);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("holds a window's pairing until Node is ready", () =>
    Effect.gen(function* () {
      const parent = yield* DesktopGatewayParent;
      const fromGateway = yield* Queue.unbounded<Uint8Array>();
      const toGateway = yield* Queue.unbounded<Uint8Array>();
      // Packaged builds open the window before the backend is up (R1).
      const bootstrap = yield* parent.bootstrap("Desk").pipe(Effect.forkScoped);
      yield* parent.attach({
        read: Stream.fromQueue(fromGateway),
        write: Sink.forEach((chunk: Uint8Array) => Queue.offer(toGateway, chunk)),
      });
      const status = { ev: "status", remote: "off", fence: "flatpak", warnings: [] };
      yield* Queue.offer(fromGateway, encodeParentFrame({ ...status, nodeReady: false }));
      yield* Effect.yieldNow;
      assert.equal(yield* Queue.size(toGateway), 0);
      yield* Queue.offer(fromGateway, encodeParentFrame({ ...status, nodeReady: true }));
      const asked = makeParentFrameReader()(yield* Queue.take(toGateway))![0] as {
        id: number;
        op: string;
      };
      assert.equal(asked.op, "bootstrap");
      const link = { env: "e", sig: "s", kem: "k", code: "c", mb: "m" };
      yield* Queue.offer(fromGateway, encodeParentFrame({ id: asked.id, link }));
      assert.deepEqual(yield* Fiber.join(bootstrap), { _tag: "Link", link });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers null to waiting requests when the gateway goes away", () =>
    Effect.gen(function* () {
      const parent = yield* DesktopGatewayParent;
      const fromGateway = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      yield* parent.attach({ read: Stream.fromQueue(fromGateway), write: Sink.drain });
      const signal = yield* parent.signal("t", "b").pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Queue.end(fromGateway);
      assert.isNull(yield* Fiber.join(signal));
      assert.isFalse(yield* parent.attached);
      const refused = yield* parent.signal("t", "b").pipe(Effect.flip);
      assert.equal(refused._tag, "GatewayParentUnavailableError");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
