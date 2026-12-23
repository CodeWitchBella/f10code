import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { browserSetupCommand } from "@t3tools/shared/hostCommands";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import { browserCommand } from "./browser.ts";

const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const BROWSER_ROOT = "/home/me/.t3/tools/chrome-headless-shell";
const BROWSER = `${BROWSER_ROOT}/linux64/154/chrome-headless-shell`;

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/** An Ubuntu host that blocks Chrome's sandbox, with a browser that lacks a library. */
const runSetup = (host: {
  readonly uid: number;
  readonly env?: Record<string, string>;
  readonly manager: string;
}) => {
  const files = new Map([
    [USERNS_RESTRICTION, "1\n"],
    [BROWSER, ""],
    [host.manager, ""],
  ]);
  const directories = new Map([
    [BROWSER_ROOT, ["linux64"]],
    [`${BROWSER_ROOT}/linux64`, ["154"]],
  ]);
  const commands: Array<string> = [];
  const fileSystem = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(files.has(path)),
    readFileString: (path) => {
      const content = files.get(path);
      return content === undefined
        ? Effect.fail(notFound("readFileString", path))
        : Effect.succeed(content);
    },
    readDirectory: (path) => {
      const entries = directories.get(path);
      return entries === undefined
        ? Effect.fail(notFound("readDirectory", path))
        : Effect.succeed(entries);
    },
  });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag !== "StandardCommand") throw new Error("Expected a standard command");
      commands.push(command.command);
      const output =
        command.command === "fc-match"
          ? "/usr/share/fonts/sans.ttf"
          : "error while loading shared libraries: libasound.so.2: cannot open shared object file\n";
      const bytes = Stream.make(new TextEncoder().encode(output));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: bytes,
        stderr: Stream.empty,
        all: bytes,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return Effect.gen(function* () {
    yield* Command.runWith(browserCommand, { version: packageJson.version })([
      "setup",
      "--base-dir",
      "/home/me/.t3",
    ]);
    return { output: (yield* TestConsole.logLines).join("\n"), commands };
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.UserId, host.uid),
    Effect.provideService(HostProcess.Environment, host.env ?? {}),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provide(Layer.mergeAll(NodeServices.layer, Layer.fresh(TestConsole.layer))),
  );
};

it.effect("browser setup prints commands that need root and never runs as root itself", () =>
  Effect.gen(function* () {
    const ubuntu = yield* runSetup({ uid: 1000, manager: "/usr/bin/apt-get" });
    expect(ubuntu.output).toContain(browserSetupCommand({ need: "sandbox" }));
    expect(ubuntu.output).toContain(browserSetupCommand({ need: "libraries", packages: "apt" }));
    expect(ubuntu.output).not.toMatch(/sudo [^\n]*\b(?:f10|t3) /);
    const fedora = yield* runSetup({ uid: 1000, manager: "/usr/bin/dnf" });
    expect(fedora.output).toContain(browserSetupCommand({ need: "libraries", packages: "dnf" }));
    // Not even the browser: the server can replace it.
    const sudo = yield* runSetup({
      uid: 0,
      env: { SUDO_USER: "me" },
      manager: "/usr/bin/apt-get",
    });
    expect(sudo.commands).toEqual([]);
    expect(sudo.output).toContain("without sudo");
  }),
);
