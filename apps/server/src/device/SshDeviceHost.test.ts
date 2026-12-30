import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SshClientArgs } from "@t3tools/ssh/appIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { SandboxMode } from "../sandboxMode.ts";
import { makeSocketPath, OpenHubSocket } from "./hubSocket.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";

/** Answers the hub's requests without a socket. */
const answerHub = (
  http: HttpClient.HttpClient,
  socketPath: typeof makeSocketPath = Effect.succeed("/run/hub.sock"),
) =>
  Effect.provideService(
    OpenHubSocket,
    Effect.map(socketPath, (socketPath) => ({
      socketPath,
      transport: {
        http,
        webSocket: () => {
          throw new Error("Unexpected WebSocket");
        },
      },
    })),
  );

// What the tunnel's remote command prints once ssh holds its forward.
const FORWARDS_HELD = "t3-device-forwards-held\n";

it.effect("forwards the hub to a private socket with the app's ssh files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const modes: string[] = [];
    const owners: string[] = [];
    const tunnelArgs: string[][] = [];
    const tunnelStdins: ChildProcess.CommandOptions["stdin"][] = [];
    const commandArgs: string[][] = [];
    let forwards = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        (forwarding ? tunnelArgs : commandArgs).push(command.args.map(String));
        if (forwarding) tunnelStdins.push(command.options.stdin);
        let output = "";
        let exitCode = 0;
        if (forwarding) {
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
          output = FORWARDS_HELD;
        } else {
          const stdin = command.options.stdin;
          if (
            !stdin ||
            typeof stdin !== "object" ||
            !("stream" in stdin) ||
            !Stream.isStream(stdin.stream)
          )
            return yield* Effect.die("Missing script");
          const script = yield* stdin.stream.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (a, b) => a + b,
            ),
          );
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          owners.push(/const owner = "([^"]+)"/.exec(script)?.[1] ?? "");
          output = JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            hubToken: "hub-token",
            helpers: { serveSimAxSettings: null, serveSimCli: null },
          });
          if (mode === "") {
            output = `${"verbose-prefix ".repeat(400)}PANIC: emulator SDK is broken\n`;
            exitCode = 1;
          }
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          exitStatus: forwarding
            ? Effect.never
            : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(SshClientArgs, ["-F", "/app/ssh/config"]),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      answerHub(
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
        ),
        makeSocketPath,
      ),
    );
    yield* host.ensureReady(() => Effect.void);
    yield* SshDeviceHost.probe({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]).toMatch(/^[a-f0-9]{24}$/);
    expect(forwards).toBe(1);
    expect(modes.filter((mode) => mode === "start")).toHaveLength(1);
    const ready = yield* host.current;
    expect(ready).not.toBeNull();
    if (ready) {
      const failed = yield* ready.run("emulator", ["-list-avds"]);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toMatch(/^\[truncated\]/);
      expect(failed.stderr).toBe(failed.stdout.trim());
      expect(failed.stderr).toMatch(/PANIC: emulator SDK is broken$/);
    }
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).hubInstalled).toBe(true);
    // Agent access starts nothing on the host: no thread on this machine could use it.
    yield* host.ensureAgentReady(() => Effect.void);
    expect(new Set(modes)).toEqual(new Set(["probe", "start", ""]));
    expect(forwards).toBe(1);
    const multiplexingOff = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
    // A user's ssh config must not be able to drop the forwards while ssh still prints its marker.
    const forwardsKept = [...multiplexingOff, "ClearAllForwardings=no"];
    expect(tunnelArgs.length).toBeGreaterThan(0);
    for (const args of tunnelArgs) {
      for (const option of forwardsKept) {
        const index = args.indexOf(option);
        expect(index).toBeGreaterThan(0);
        expect(args[index - 1]).toBe("-o");
      }
      expect(args.slice(0, 2)).toEqual(["-F", "/app/ssh/config"]);
      expect(args[args.indexOf("test.example") - 1]).toBe("--");
      // The tunnel lives only as long as the server holds the write end of its stdin.
      expect(args).not.toContain("-N");
      const remote = args.slice(args.indexOf("test.example") + 1);
      expect(remote.slice(0, 3)).toEqual(["exec", "sh", "-c"]);
      expect(remote[3]).toContain("echo t3-device-forwards-held;");
      // Without heartbeats the host ends its own sshd connection, which a lost link never closes.
      expect(remote[3]).toMatch(/kill \$PPID'$/);
    }
    expect(tunnelStdins).toHaveLength(tunnelArgs.length);
    for (const stdin of tunnelStdins) {
      if (!Stream.isStream(stdin)) return yield* Effect.die("Missing heartbeat");
      const beat = yield* stdin.pipe(Stream.decodeText(), Stream.runHead);
      expect(Option.getOrNull(beat)).toBe("\n");
    }
    expect(commandArgs.length).toBeGreaterThan(0);
    for (const args of commandArgs) {
      for (const option of multiplexingOff) expect(args).not.toContain(option);
    }
    const socketPath = tunnelArgs[0]![tunnelArgs[0]!.indexOf("-L") + 1]!.replace(
      /:127\.0\.0\.1:1234$/,
      "",
    );
    const folder = yield* fs.stat(path.dirname(socketPath));
    expect(folder.mode & 0o777).toBe(0o700);
    yield* host.stop;
    expect(forwards).toBe(0);
    expect(yield* fs.exists(path.dirname(socketPath))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("sends nothing to the socket until ssh reports it holds the forward", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // ssh exits without its marker when it cannot bind the socket.
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        const output = forwarding
          ? ""
          : JSON.stringify({
              nodePath: "/node",
              platforms: [{ platform: "ios", available: true }],
              hubPort: 1234,
              hubToken: "hub-token",
              helpers: { serveSimAxSettings: null, serveSimCli: null },
            });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.make(new TextEncoder().encode("Could not request local forwarding.\n")),
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(forwarding ? 255 : 0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(forwarding ? 255 : 0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const requests: string[] = [];
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      // Something else answers on the socket.
      answerHub(
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push(request.url);
            return HttpClientResponse.fromWeb(request, new Response("ok"));
          }),
        ),
      ),
    );
    const result = yield* host.ensureReady(() => Effect.void).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(yield* host.current).toBeNull();
    expect(requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not go ready on a forward whose ssh exited after confirming it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // ssh held the forward long enough to print its marker, then exited.
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        const output = forwarding
          ? FORWARDS_HELD
          : JSON.stringify({
              nodePath: "/node",
              platforms: [{ platform: "ios", available: true }],
              hubPort: 1234,
              hubToken: "hub-token",
              helpers: { serveSimAxSettings: null, serveSimCli: null },
            });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(forwarding ? 255 : 0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(forwarding ? 255 : 0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const statuses: string[] = [];
    const host = yield* SshDeviceHost.make(
      { kind: "ssh", id: "test", label: "Test", target: "test.example" },
      (status) =>
        Effect.sync(() => {
          statuses.push(status);
        }),
    ).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      // Something else answers the readiness probe.
      answerHub(
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
        ),
      ),
    );
    const result = yield* host.ensureReady(() => Effect.void).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(statuses).not.toContain("ready");
    expect(yield* host.current).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("lists Android devices without probing the host again once it reports Android", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const modes: string[] = [];
    let androidInstalled = false;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        let output = FORWARDS_HELD;
        if (!forwarding) {
          const stdin = command.options.stdin;
          const script =
            stdin && typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
              ? yield* stdin.stream.pipe(
                  Stream.decodeText(),
                  Stream.runFold(
                    () => "",
                    (a, b) => a + b,
                  ),
                )
              : "";
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          output =
            mode === ""
              ? "Pixel_8\n"
              : JSON.stringify({
                  nodePath: "/node",
                  platforms: [
                    { platform: "ios", available: true },
                    { platform: "android", available: androidInstalled },
                  ],
                  hubPort: 1234,
                  hubToken: "hub-token",
                  helpers: { serveSimAxSettings: null, serveSimCli: null },
                });
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: forwarding
            ? Effect.never
            : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      answerHub(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                request.url.endsWith("/api/devices")
                  ? JSON.stringify({ simulators: [], emulators: [] })
                  : "ok",
              ),
            ),
          ),
        ),
      ),
    );
    const ready = yield* host.ensureReady(() => Effect.void);
    const androidNames = ready.devices.list.pipe(
      Effect.map((list) =>
        list.devices.filter((device) => device.platform === "android").map((device) => device.name),
      ),
    );

    modes.splice(0);

    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);

    // The SDK appears after connecting, so the next listing still probes the host.
    androidInstalled = true;
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual(["probe", ""]);

    // Android is now known to be available, so listing only runs `emulator -list-avds`.
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual([""]);

    androidInstalled = false;
    expect((yield* host.platformAvailability("android")).available).toBe(false);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);

    androidInstalled = true;
    yield* host.inspect;
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual([""]);
    yield* host.stop;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "keeps the SSH forward through slow health probes and reconnects once the hub stays down",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      let forwardSpawns = 0;
      let hubAnswers = true;
      const ready = yield* Queue.unbounded<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          // A fresh forward reaches a working hub again.
          if (forwarding && ++forwardSpawns > 1) hubAnswers = true;
          const output = forwarding
            ? FORWARDS_HELD
            : JSON.stringify({
                nodePath: "/node",
                platforms: [{ platform: "ios", available: true }],
                hubPort: 1234,
                hubToken: "hub-token",
                helpers: { serveSimAxSettings: null, serveSimCli: null },
              });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: forwarding
              ? Effect.never
              : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(forwarding),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make(
        {
          kind: "ssh",
          id: "test",
          label: "Test",
          target: "test.example",
        },
        (status) =>
          status === "ready" ? Queue.offer(ready, undefined).pipe(Effect.asVoid) : Effect.void,
      ).pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        answerHub(
          HttpClient.make((request) =>
            hubAnswers
              ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
              : Effect.never,
          ),
        ),
      );
      yield* host.ensureReady(() => Effect.void);
      yield* Queue.take(ready);
      expect(forwardSpawns).toBe(1);

      // A loaded host can miss a probe or two without being gone; the forward stays up.
      hubAnswers = false;
      yield* TestClock.adjust("30 seconds");
      hubAnswers = true;
      yield* TestClock.adjust("2 minutes");
      expect(forwardSpawns).toBe(1);

      // A hub that keeps missing probes is still replaced.
      hubAnswers = false;
      // Recovery reset the miss count, so two new misses do not reconnect yet.
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(1);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(ready);
      expect(forwardSpawns).toBe(2);
      yield* host.stop;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer())),
    ),
);

it.effect.each([
  {
    name: "a Windows PowerShell login shell",
    exitCode: 1,
    stderr: "sh : The term 'sh' is not recognized as the name of a cmdlet\r\n",
    shellEcho: "%OS%\r\nWindows_NT\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Linux host without npm",
    exitCode: 1,
    stderr: "npm is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: "linux",
    windows: false,
  },
  {
    name: "an untrusted host key",
    exitCode: 255,
    stderr: "Host key verification failed.\r\n",
    shellEcho: "Windows_NT\n",
    nodePlatform: "win32",
    windows: false,
    connect: { reason: "host_key_unknown", detail: "Host key verification failed." },
  },
  {
    name: "a rejected login",
    exitCode: 255,
    stderr: "me@test.example: Permission denied (publickey).\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: { reason: "auth", detail: "me@test.example: Permission denied (publickey)." },
  },
])(
  "probe failure on $name keeps the SSH cause",
  ({ exitCode, stderr, shellEcho, nodePlatform, windows, connect }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const shellChecks: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const remote = command.args.slice(command.args.indexOf("test.example") + 1).join(" ");
          const shellCheck = remote === "echo %OS% $env:OS";
          const platformCheck = remote === "node -p process.platform";
          if (shellCheck || platformCheck) shellChecks.push(remote);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(
              new TextEncoder().encode(
                shellCheck ? shellEcho : platformCheck ? `${nodePlatform ?? ""}\n` : "",
              ),
            ),
            stderr: Stream.make(
              new TextEncoder().encode(shellCheck || platformCheck ? "" : stderr),
            ),
            all: Stream.empty,
            exitCode: Effect.succeed(
              ChildProcessSpawner.ExitCode(
                shellCheck ? 0 : platformCheck ? (nodePlatform === null ? 1 : 0) : exitCode,
              ),
            ),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(
                shellCheck ? 0 : platformCheck ? (nodePlatform === null ? 1 : 0) : exitCode,
              ),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const failure = yield* SshDeviceHost.probe({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
      );
      expect(failure).toMatchObject({ _tag: "DeviceHostError", step: "probe" });
      const sshFailure = { _tag: "SshCommandError", exitCode, stderr };
      expect(failure.cause).toMatchObject(
        windows
          ? { _tag: "SshWindowsHostError", cause: sshFailure }
          : connect
            ? { _tag: "SshConnectError", ...connect, target: "test.example", cause: sshFailure }
            : sshFailure,
      );
      // A transport failure has no remote shell to ask.
      if (exitCode === 255) expect(shellChecks).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const testHost = { kind: "ssh" as const, id: "test", label: "Test", target: "me@test.example" };

/** An ssh that answers a probe or `start` with a hub and holds every forward, unless `respond` says else. */
const fakeSsh = (
  respond: (kind: "start" | "forward") => {
    readonly stderr?: string;
    readonly exit?: Effect.Effect<number>;
  },
  open = { forwards: 0 },
) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const forward = command._tag === "StandardCommand" && command.args.includes("-L");
      const { stderr = "", exit = forward ? Effect.never : Effect.succeed(0) } = respond(
        forward ? "forward" : "start",
      );
      if (forward) {
        open.forwards++;
        yield* Effect.addFinalizer(() => Effect.sync(() => open.forwards--));
      }
      const exitCode = Effect.map(exit, ChildProcessSpawner.ExitCode);
      const started = JSON.stringify({
        nodePath: "/node",
        platforms: [{ platform: "ios", available: true }],
        hubPort: 1234,
        hubToken: "hub-token",
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(
          new TextEncoder().encode(stderr ? "" : forward ? FORWARDS_HELD : started),
        ),
        stderr: Stream.make(new TextEncoder().encode(stderr)),
        all: Stream.empty,
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(forward),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
const hubOk = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
);

const CHANGED_KEY = `@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@
@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @
@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@
Offending ED25519 key in /app/known_hosts:1
Host key for [test.example]:2222 has changed and you have requested strict checking.
Host key verification failed.
`.replaceAll("\n", "\r\n");

it.effect.each([
  { name: "a dropped start", at: "start", stderr: "Connection closed by 192.0.2.1", attempts: 3 },
  { name: "a dropped tunnel", at: "forward", stderr: "Connection reset by peer", attempts: 3 },
  {
    name: "a forbidden tunnel",
    at: "forward",
    stderr: "channel 0: open failed: administratively prohibited: open failed",
    attempts: 1,
  },
  {
    name: "a refused login",
    at: "start",
    stderr: "me@test.example: Permission denied (publickey).",
    attempts: 1,
  },
  { name: "a changed host key", at: "forward", stderr: CHANGED_KEY, attempts: 1 },
])("the first connection makes $attempts attempts after $name", ({ at, stderr, attempts }) =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    let failures = 0;
    const host = yield* SshDeviceHost.make(testHost).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        fakeSsh((kind) => {
          if (kind !== at) return {};
          failures++;
          return { stderr, exit: Effect.succeed(255) };
        }),
      ),
      answerHub(hubOk),
    );
    yield* host.ensureReady(() => Effect.void).pipe(Effect.flip);
    expect(failures).toBe(attempts);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("a reconnect that fails leaves the connection a user's retry opened alone", () =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const drop = yield* Deferred.make<number>();
    const reconnecting = yield* Deferred.make<void>();
    const failed = yield* Deferred.make<void>();
    const retried = yield* Deferred.make<void>();
    const open = { forwards: 0 };
    let starts = 0;
    let forwards = 0;
    const host = yield* SshDeviceHost.make(testHost, (status) =>
      status === "starting"
        ? Deferred.succeed(reconnecting, undefined).pipe(Effect.asVoid)
        : status === "failed"
          ? // The user presses Retry while the failure is being shown.
            Deferred.succeed(failed, undefined).pipe(
              Effect.andThen(Deferred.await(retried)),
              Effect.timeoutOption("1 second"),
              Effect.asVoid,
            )
          : Effect.void,
    ).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        fakeSsh((kind) => {
          if (kind === "forward") return ++forwards === 1 ? { exit: Deferred.await(drop) } : {};
          // The probe, the first start, then the reconnect's.
          return ++starts === 3 ? { stderr: "Connection closed", exit: Effect.succeed(255) } : {};
        }, open),
      ),
      answerHub(hubOk),
    );
    yield* host.ensureReady(() => Effect.void);
    yield* Deferred.succeed(drop, 255);
    yield* Deferred.await(reconnecting);
    yield* TestClock.adjust("1 second");
    yield* Deferred.await(failed);
    const retry = yield* host
      .ensureReady(() => Effect.void)
      .pipe(
        Effect.tap(() => Deferred.succeed(retried, undefined)),
        Effect.forkChild,
      );
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(retry);
    yield* TestClock.adjust("5 seconds");
    expect({ forwards, open: open.forwards }).toEqual({ forwards: 2, open: 1 });
    expect(yield* host.current).not.toBeNull();
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer())),
  ),
);

it.effect("in the sandbox, SSH errors point to the app's own files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = path.join(yield* fs.makeTempDirectoryScoped(), "it's here");
    const messageFor = (stderr: string) =>
      SshDeviceHost.probe(testHost).pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
        Effect.provideService(SandboxMode, true),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeSsh(() => ({ stderr, exit: Effect.succeed(255) })),
        ),
        Effect.flip,
        Effect.map(({ cause }) => (cause as Error).message),
      );
    const changed = yield* messageFor(CHANGED_KEY);
    expect(changed).toMatch(
      /ssh-keygen -f '\/.*\/it'\\''s here\/.*ssh\/known_hosts' -R '\[test\.example\]:2222'$/u,
    );
    expect(yield* messageFor("me@test.example: Permission denied (publickey).")).toContain(
      "Settings → Devices",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("a Windows server refuses the test and the start before running ssh", () =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const errors = yield* Effect.gen(function* () {
      const host = yield* SshDeviceHost.make(testHost);
      return [
        yield* Effect.flip(SshDeviceHost.probe(testHost)),
        yield* Effect.flip(host.ensureReady(() => Effect.void)),
      ];
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("Windows runs no ssh")),
      ),
      answerHub(hubOk),
    );
    for (const error of errors)
      expect(error.cause).toMatchObject({ message: expect.stringContaining("not Windows") });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
