import * as NodeUtil from "node:util";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SshClientArgs } from "./appIdentity.ts";
import { parseSshResolveOutput, remoteStateKey, runSshCommand } from "./command.ts";
import { SshCommandError } from "./errors.ts";
import { issueRemotePairingToken, launchOrReuseRemoteServer } from "./tunnel.ts";

const encoder = new TextEncoder();

const makeFailedProcess = (input: { readonly stdout: string; readonly stderr?: string }) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user julius", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      );
    }),
  );

  it.effect("passes an option-shaped alias to ssh as the destination", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
      return Effect.succeed(makeFailedProcess({ stdout: "", stderr: "bad hostname\n" }));
    });
    return runSshCommand(
      { alias: "-oProxyCommand=false", hostname: "devbox", username: null, port: null },
      { remoteCommandArgs: ["sh", "-s"] },
    ).pipe(
      Effect.flip,
      Effect.map(() => {
        assert.deepEqual(spawned[0]?.slice(-4), ["--", "-oProxyCommand=false", "sh", "-s"]);
      }),
      Effect.provide(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("starts ssh with the app's client args only when they are set", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
      return Effect.succeed(makeFailedProcess({ stdout: "" }));
    });
    const run = runSshCommand(
      { alias: "devbox", hostname: "devbox", username: null, port: null },
      { preHostArgs: ["-G"] },
    ).pipe(Effect.flip);
    return Effect.gen(function* () {
      yield* run;
      yield* run.pipe(Effect.provideService(SshClientArgs, ["-F", "/app/ssh/config"]));
      assert.deepEqual(spawned[0]?.slice(0, 2), ["-o", "BatchMode=yes"]);
      assert.deepEqual(spawned[1]?.slice(0, 4), ["-F", "/app/ssh/config", "-o", "BatchMode=yes"]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  // Remote servers store state under this key, so it must not change across releases.
  it.effect("derives a stable remote state key", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* remoteStateKey({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        }),
        "711bc738002d72fd",
      );
      assert.equal(
        yield* remoteStateKey({
          alias: "fixture",
          hostname: "fixture",
          username: null,
          port: null,
        }),
        "326264c4f08c8a0c",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("keeps a pairing link's secrets out of failures and logs", () => {
    const link =
      "https://f10.example.com/app/pair#token=23456789ABCD&env=fake-env&sig=fake-sig&kem=fake-kem&nt=https://ntfy.example.com&mb=fake-mailbox";
    const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
    const runner = { archiveVersion: "1.2.3" };
    const logged: Array<unknown> = [];
    const logger = Logger.make(({ message }) => void logged.push(message));
    const failWith = (output: { readonly stdout: string; readonly stderr?: string }) =>
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(makeFailedProcess(output))),
      );
    const answerWith = (stdout: string) =>
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...makeFailedProcess({ stdout }),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            }),
          ),
        ),
      );

    return Effect.gen(function* () {
      const failures = [
        yield* runSshCommand(target).pipe(
          failWith({ stdout: `{"pairingLinkId":"lnk_1","url":"${link}"}\n` }),
          Effect.flip,
        ),
        // Cut off inside the link, as a timeout leaves it.
        yield* runSshCommand(target).pipe(
          failWith({ stdout: `{"url":"${link.slice(0, link.indexOf("&"))}` }),
          Effect.flip,
        ),
        yield* runSshCommand(target).pipe(
          failWith({ stdout: "", stderr: `Pairing link: ${link}\n` }),
          Effect.flip,
        ),
        // What `serve` and `pair` print, as a failed launch copies it from the server's log.
        yield* runSshCommand(target).pipe(
          failWith({
            stdout: "",
            stderr: [
              "Token: 23456789ABCD",
              "Pairing URL: http://10.0.0.5:3773/pair#token=23456789ABCD",
              "App link: t3code://pair?pairingUrl=http%3A%2F%2F10.0.0.5%3A3773%2Fpair%23token%3D23456789ABCD",
              "  █▀▀▀▀▀█ ▄▀ █▀▀▀▀▀█  ",
              "  █ ███ █ ▀█ █ ███ █  ",
              '{"line":"{\\"credential\\":\\"23456789ABCD\\"}"}',
              "See https://f10.example.com/docs#install",
            ].join("\n"),
          }),
          Effect.flip,
        ),
        // Unusable answers, whose decode errors quote what they read.
        yield* issueRemotePairingToken(target, undefined, runner).pipe(
          answerWith(`${link}\n`),
          Effect.flip,
        ),
        yield* issueRemotePairingToken(target, undefined, runner).pipe(
          answerWith(`{"credential":{"url":"${link}"}}\n`),
          Effect.flip,
        ),
        yield* launchOrReuseRemoteServer(target, undefined, runner).pipe(
          answerWith(`${link}\n`),
          Effect.flip,
        ),
      ];
      for (const text of [...failures, logged].map((value) =>
        NodeUtil.inspect(value, { depth: 9 }),
      )) {
        assert.notMatch(text, /23456789ABCD|fake-|[█▀▄]/);
      }
      assert.include(failures[0]?.message, "https://f10.example.com/app/pair#token=[redacted]");
      assert.include(failures[3]?.message, "See https://f10.example.com/docs#install");
      assert.isNotEmpty(logged);
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Logger.layer([logger]))),
    );
  });

  it.effect("keeps redacted output the command emitted before timing out", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.concat(
            Stream.make(encoder.encode('PROGRESS: extracting\n{"credential":"pairing-secret"}\n')),
            Stream.never,
          ),
          stderr: Stream.concat(
            Stream.make(encoder.encode("REMOTE: waiting for archive extraction\n")),
            Stream.never,
          ),
          all: Stream.empty,
          exitCode: Effect.never,
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fiber = yield* runSshCommand(
        { alias: "devbox", hostname: "devbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000, keepErrorOutputTail: true },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);

      assert.instanceOf(failure, SshCommandError);
      assert.equal(failure.exitCode, null);
      assert.equal(failure.stdout, 'PROGRESS: extracting\n{"credential":"[redacted]"}\n');
      assert.equal(failure.stderr, "REMOTE: waiting for archive extraction\n");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner)));
  });
});
