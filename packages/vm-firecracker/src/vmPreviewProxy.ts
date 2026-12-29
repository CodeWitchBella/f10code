// oxlint-disable effecttsgo/node-builtin-import -- Speaks SOCKS on Node sockets and carries their tunnels.
/**
 * The network of the browser that draws a VM's servers on the host. Chrome sends every connection
 * here, and only here is it decided where one goes: a loopback name leads into the VM, never to the
 * host, and any other to an allowed host. It speaks SOCKS, which no web page of the user's own
 * browser can speak to the port.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";

import { isVmHostAllowlisted, type VmId, type VmReachableHosts } from "@t3tools/contracts";
import { vmPageHosts } from "@t3tools/shared/pageNetwork";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  checkPageConnect,
  systemDial,
  systemLookup,
  TUNNEL_PORT,
  VmPageProxyError,
  type VmProxyOptions,
} from "./VmProxy.ts";
import { VM_GUEST_FORWARDER_PORTS, VmRuntime, type VmHandle, type VmProcess } from "./VmRuntime.ts";

const HANDSHAKE_TIMEOUT = "10 seconds";
const GUEST_CONNECT_TIMEOUT = "10 seconds";
const MAX_CONNECTIONS = 128;
/** The longest greeting and CONNECT together: 257 and 262 bytes. */
const MAX_HANDSHAKE_BYTES = 519;

const SUCCEEDED = 0;
const COMMAND_NOT_SUPPORTED = 7;
const BLOCKED = 4;
const NOT_LISTENING = 5;

const socksReply = (code: number) => Uint8Array.of(5, code, 0, 1, 0, 0, 0, 0, 0, 0);

const LOOPBACK = new NodeNet.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
// Connecting to the unspecified address reaches this machine too.
LOOPBACK.addAddress("0.0.0.0", "ipv4");
LOOPBACK.addAddress("::1", "ipv6");
LOOPBACK.addAddress("::", "ipv6");

const isLoopback = (hostname: string) => {
  const name = hostname.toLowerCase().replace(/\.$/u, "");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  const family = NodeNet.isIP(name);
  return family !== 0 && LOOPBACK.check(name, family === 4 ? "ipv4" : "ipv6");
};

interface SocksTarget {
  readonly hostname: string;
  readonly port: number;
}

const ipv6 = (bytes: Buffer) =>
  Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16)).join(":");

/** Undefined until the whole request has arrived. */
const parseConnect = (data: Buffer): SocksTarget | "invalid" | undefined => {
  if (data.length < 5) return undefined;
  const type = data[3];
  const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + data[4]! : undefined;
  if (data[0] !== 5 || data[1] !== 1 || length === undefined) return "invalid";
  if (data.length < 4 + length + 2) return undefined;
  const host = data.subarray(4, 4 + length);
  return {
    hostname:
      type === 1 ? host.join(".") : type === 4 ? ipv6(host) : host.subarray(1).toString("latin1"),
    port: data.readUInt16BE(4 + length),
  };
};

/** Answers the greeting and reads the CONNECT. The client sends nothing more until its reply. */
const readTarget = (socket: NodeNet.Socket) =>
  Effect.callback<SocksTarget | "invalid" | undefined>((resume) => {
    let received = Buffer.alloc(0);
    let greeted = false;
    const settle = (target: SocksTarget | "invalid" | undefined) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.pause();
      resume(Effect.succeed(target));
    };
    const onClose = () => settle(undefined);
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length > MAX_HANDSHAKE_BYTES) return settle(undefined);
      if (!greeted) {
        const methods = received[1];
        if (methods === undefined || received.length < 2 + methods) return;
        if (received[0] !== 5 || !received.subarray(2, 2 + methods).includes(0)) {
          return settle(undefined);
        }
        socket.write(Uint8Array.of(5, 0));
        received = received.subarray(2 + methods);
        greeted = true;
      }
      const target = parseConnect(received);
      if (target !== undefined) settle(target);
    };
    socket.on("data", onData);
    socket.once("close", onClose);
  });

/**
 * Whether this user opened the connection. Chrome can't authenticate to a SOCKS proxy, and any
 * account of the machine can reach a loopback port.
 */
const isOwnConnection = (socket: NodeNet.Socket) =>
  Effect.promise(async () => {
    const end = (port: number | undefined) =>
      `0100007F:${(port ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
    const [client, listener] = [end(socket.remotePort), end(socket.localPort)];
    const table = await NodeFSP.readFile("/proc/net/tcp", "utf8").catch(() => "");
    const row = table
      .split("\n")
      .map((line) => line.trim().split(/\s+/u))
      .find((fields) => fields[1] === client && fields[2] === listener);
    return row !== undefined && Number(row[7]) === process.getuid?.();
  });

class ClientGone extends Schema.TaggedError<ClientGone>()("ClientGone", {
  cause: Schema.Defect(),
}) {}

const write = (socket: NodeNet.Socket, chunk: Uint8Array) =>
  Effect.callback<void, ClientGone>((resume) => {
    socket.write(chunk, (cause) =>
      resume(cause ? Effect.fail(new ClientGone({ cause })) : Effect.void),
    );
  });

const GUEST_LOOPBACKS = ["TCP4:127.0.0.1", "TCP6:[::1]"] as const;

/** A connection to a port on the guest's loopback; undefined when nothing there takes it. */
const connectGuest = Effect.fn("VmPreviewProxy.connectGuest")(function* (
  vm: VmHandle,
  address: (typeof GUEST_LOOPBACKS)[number],
  port: number,
) {
  const process = yield* vm.spawn({
    // Twice `-d` for the line below. `-t` ends it soon after the server closes its side.
    command: ["/usr/bin/socat", "-d", "-d", "-t", "0.05", "-", `${address}:${port}`],
    cwd: "/",
  });
  const connected = yield* process.stderr.pipe(
    Stream.decodeText(),
    Stream.scan(
      () => "",
      (text, chunk) => (text + chunk).slice(-4096),
    ),
    Stream.filter((text) => text.includes("starting data transfer loop")),
    Stream.runHead,
    Effect.timeoutOption(GUEST_CONNECT_TIMEOUT),
  );
  return Option.isSome(Option.flatten(connected)) ? process : undefined;
});

/** Joins them until either side ends. */
const joinGuest = (socket: NodeNet.Socket, guest: VmProcess) =>
  Effect.raceFirst(
    Stream.fromAsyncIterable(socket, (cause) => new ClientGone({ cause })).pipe(
      Stream.map((chunk) => new Uint8Array(chunk as Buffer)),
      Stream.run(guest.stdin),
    ),
    guest.stdout.pipe(Stream.runForEach((chunk) => write(socket, chunk))),
  );

export interface VmPreviewProxy {
  /** On 127.0.0.1. */
  readonly port: number;
  /** Closes the connections to hosts that are no longer allowed. */
  readonly recheck: Effect.Effect<void>;
  /**
   * While asleep it opens no connection and holds none into the VM, each of which keeps the VM
   * running. It starts awake.
   */
  readonly setAwake: (awake: boolean) => Effect.Effect<void>;
}

/** Closes, with its connections, with the scope. */
export const servePreview = Effect.fn("VmPreviewProxy.serve")(function* (
  options: {
    readonly vmId: VmId;
    /** What the VM may reach, read for every connection. Its pages get less: `vmPageHosts`. */
    readonly hosts: Effect.Effect<VmReachableHosts>;
    /** A page was refused this host because it, or one it shares an entry with, is download only. */
    readonly onDownloadOnly?: (hostname: string) => Effect.Effect<void>;
  } & Pick<VmProxyOptions, "lookup" | "dial">,
): Effect.fn.Return<VmPreviewProxy, VmPageProxyError, Scope.Scope> {
  const runtime = yield* VmRuntime;
  const lookup = options.lookup ?? systemLookup;
  const dial = options.dial ?? systemDial;
  const pageHosts = Effect.map(options.hosts, vmPageHosts);
  /** The host each connection leads to, undefined for the VM and until it is known. */
  const connections = new Map<NodeNet.Socket, string | undefined>();
  const loopbacks = new Map<number, (typeof GUEST_LOOPBACKS)[number]>();
  let awake = true;

  const serveGuest = Effect.fn("VmPreviewProxy.serveGuest")(function* (
    socket: NodeNet.Socket,
    port: number,
  ) {
    if (VM_GUEST_FORWARDER_PORTS.has(port)) return socket.end(socksReply(BLOCKED));
    // Never boots a stopped VM: its servers are gone, and looking at a page is no reason to.
    const vm = yield* runtime.ensure(options.vmId, { needs: "memory" });
    const last = loopbacks.get(port);
    const order = GUEST_LOOPBACKS.toSorted((left, right) =>
      left === last ? -1 : right === last ? 1 : 0,
    );
    for (const address of order) {
      const guest = yield* connectGuest(vm, address, port);
      if (guest === undefined) continue;
      loopbacks.set(port, address);
      if (!awake) return;
      yield* write(socket, socksReply(SUCCEEDED));
      return yield* joinGuest(socket, guest);
    }
    loopbacks.delete(port);
    return socket.end(socksReply(NOT_LISTENING));
  }, Effect.scoped);

  const serveHost = Effect.fn("VmPreviewProxy.serveHost")(function* (
    socket: NodeNet.Socket,
    target: SocksTarget,
  ) {
    const checked = yield* checkPageConnect({
      authority: `${target.hostname}:${target.port}`,
      hosts: options.hosts,
      lookup,
    });
    if (checked.result === "forbidden") {
      if (checked.downloadOnly) yield* options.onDownloadOnly?.(checked.hostname) ?? Effect.void;
      return socket.end(socksReply(BLOCKED));
    }
    if (checked.result === "unresolved") return socket.end(socksReply(NOT_LISTENING));
    if (socket.destroyed) return;
    connections.set(socket, checked.hostname);
    // Again, now that a recheck finds it: the list may have changed during the lookup.
    if (!isVmHostAllowlisted(yield* pageHosts, checked.hostname)) {
      return socket.end(socksReply(BLOCKED));
    }
    const upstream = dial({
      hostname: checked.hostname,
      port: TUNNEL_PORT,
      addresses: checked.addresses,
    });
    let established = false;
    upstream.once("connect", () => {
      established = true;
      socket.write(socksReply(SUCCEEDED));
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (established) socket.destroy();
      else socket.end(socksReply(NOT_LISTENING));
    });
    upstream.once("close", () => {
      if (established) socket.destroy();
    });
    socket.once("close", () => upstream.destroy());
  });

  const serve = Effect.fn("VmPreviewProxy.serveConnection")(function* (socket: NodeNet.Socket) {
    const target = yield* Effect.gen(function* () {
      return (yield* isOwnConnection(socket)) ? yield* readTarget(socket) : undefined;
    }).pipe(Effect.timeoutOption(HANDSHAKE_TIMEOUT), Effect.map(Option.getOrUndefined));
    if (target === undefined || !awake) return void socket.destroy();
    if (target === "invalid") return void socket.end(socksReply(COMMAND_NOT_SUPPORTED));
    if (!isLoopback(target.hostname)) return void (yield* serveHost(socket, target));
    yield* serveGuest(socket, target.port).pipe(
      Effect.catch(() => Effect.sync(() => socket.end(socksReply(NOT_LISTENING)))),
      Effect.ensuring(Effect.sync(() => socket.end())),
    );
  });

  const run = yield* FiberSet.makeRuntime<never>();
  const server = NodeNet.createServer({ noDelay: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    if (!awake || connections.size >= MAX_CONNECTIONS) return void socket.destroy();
    connections.set(socket, undefined);
    const fiber = run(serve(socket));
    socket.once("close", () => {
      connections.delete(socket);
      fiber.interruptUnsafe();
    });
  });
  yield* Effect.addFinalizer(() =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
      for (const socket of connections.keys()) socket.destroy();
    }),
  );
  yield* Effect.callback<void, VmPageProxyError>((resume) => {
    server.once("error", (cause) => resume(Effect.fail(new VmPageProxyError({ cause }))));
    server.listen(0, "127.0.0.1", () => resume(Effect.void));
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new VmPageProxyError({ cause: new Error("The proxy has no port.") });
  }

  return {
    port: address.port,
    recheck: Effect.map(pageHosts, (allowlist) => {
      for (const [socket, hostname] of connections) {
        if (hostname !== undefined && !isVmHostAllowlisted(allowlist, hostname)) socket.destroy();
      }
    }),
    setAwake: (next) =>
      Effect.sync(() => {
        awake = next;
        if (next) return;
        for (const [socket, hostname] of connections) {
          if (hostname === undefined) socket.destroy();
        }
      }),
  };
});
