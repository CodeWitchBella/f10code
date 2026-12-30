import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import { pairCommand } from "./pair.ts";
import { serveCommand } from "./serverCommand.ts";
import { upsertServiceEnv } from "./service.ts";
import { statusCommand, upCommand } from "./up.ts";

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logs: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("t3 up", (it) => {
  afterEach(() => vi.restoreAllMocks());

  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `<baseDir>` standing for the test's home. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    /** Runs as the packaged Linux CLI, whose server f10-gateway starts. */
    readonly gateway?: boolean;
    /** Installs an f10-gateway that answers as the real one does when none runs for this home. */
    readonly gatewayStopped?: boolean;
    readonly pairs?: boolean;
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "nothing changed",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "--connect is refused without changing anything",
      installed: true,
      env: "",
      args: ["--connect"],
      fails: true,
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "the local network opens",
      prints: ["Run `t3 pair --base-dir <baseDir>`."],
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "preserves multiline values under keys with punctuation",
      installed: false,
      env: 'build.profile="local\nT3CODE_LAN=false\n"\napp:mode="dev\nT3CODE_LAN=false\n"\n',
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter:
        'build.profile="local\nT3CODE_LAN=false\n"\napp:mode="dev\nT3CODE_LAN=false\n"\nT3CODE_LAN=true\n',
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `t3 up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 2,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the old default is kept",
      installed: true,
      env: "",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "f10-gateway's server has no LAN to choose, so --lan is refused",
      gateway: true,
      fails: true,
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "f10-gateway's service is set up without a network choice",
      gateway: true,
      prints: ["Run `t3 pair --base-dir <baseDir>`."],
      omits: "Local network",
      installed: false,
      env: "",
      args: [],
      installs: 1,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status claims no LAN access under f10-gateway, whatever service.env asks for",
      gateway: true,
      reportStatus: true,
      status: { startFailure: { reason: "refusing to start: no passt" } },
      prints: [
        "does not start",
        "refusing to start: no passt",
        "Fix that, then run `t3 service install --base-dir <baseDir>`.",
        "T3CODE_LAN in service.env does nothing.",
      ],
      omits: "pairing code only",
      installed: true,
      env: "T3CODE_LAN=true\n",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "status names the command that starts a server that isn't installed as a service",
      gateway: true,
      gatewayStopped: true,
      reportStatus: true,
      prints: ["Run `t3 service install --base-dir <baseDir>` to start it in the background"],
      omits: "no gateway for",
      installed: false,
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "pair names the command that starts a stopped service",
      gateway: true,
      gatewayStopped: true,
      pairs: true,
      status: { problems: ["service-stopped"] },
      prints: ["Run `t3 service install --base-dir <baseDir>` to start it"],
      omits: "no gateway for",
      fails: true,
      installed: true,
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "pair names the other home's service instead of starting a second server",
      gateway: true,
      gatewayStopped: true,
      pairs: true,
      status: { otherBaseDir: "/srv/f10" },
      prints: ["run `t3 pair --base-dir /srv/f10`"],
      omits: "`t3 --base-dir",
      fails: true,
      installed: true,
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      const bootService = BootService.BootService.of({
        status: Effect.succeed(status),
        withStopped: (operation) => operation,
        restart: Effect.sync(() => restarts++).pipe(
          Effect.andThen(
            input.restartFails === true
              ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
              : Effect.succeed("restarted" as const),
          ),
        ),
        install: () =>
          status.otherBaseDir !== undefined
            ? Effect.fail(
                new BootService.BootServiceOtherBaseDirError({
                  installedBaseDir: status.otherBaseDir,
                  baseDir,
                }),
              )
            : input.installFails === true
              ? Effect.fail(
                  new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                )
              : Effect.sync(() => {
                  installs++;
                  return {
                    program: ["t3"],
                    baseDir,
                    unitPath: status.unitPath,
                    logs: status.logs,
                  };
                }),
        uninstall: Effect.succeed(false),
      });

      if (input.gateway === true) vi.spyOn(ServerConfig, "packaged", "get").mockReturnValue(true);
      if (input.answer !== undefined) yield* asTerminal;
      if (input.gatewayStopped === true) {
        yield* fs.makeDirectory(`${baseDir}/gateway/bin`, { recursive: true });
        yield* fs.writeFileString(
          `${baseDir}/gateway/bin/f10-gateway`,
          "#!/bin/sh\necho 'f10-gateway: F10 is not running (no gateway for /g); start it' >&2\nexit 1\n",
          { mode: 0o755 },
        );
      }
      const version = { version: packageJson.version };
      const run = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
        if (input.pairs) return yield* Command.runWith(pairCommand, version)(args);
        if (input.reportStatus) return yield* Command.runWith(statusCommand, version)(args);
        return yield* Command.runWith(upCommand, version)(args);
      });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(BootService.BootService, bootService),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.Platform, "linux"),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.zipWith(TestConsole.logLines, (exit, lines) => ({
          exit,
          lines: [
            ...lines.map(String),
            ...(Exit.isFailure(exit) ? [String(Cause.squash(exit.cause))] : []),
          ],
        })),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      for (const line of input.prints ?? []) {
        expect(lines.join("\n")).toContain(line.replace("<baseDir>", baseDir));
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );
});

it.effect("serve refuses the network options f10-gateway's server can't honour", () =>
  Effect.gen(function* () {
    vi.spyOn(ServerConfig, "packaged", "get").mockReturnValue(true);
    const error = yield* Command.runWith(serveCommand, { version: packageJson.version })([
      "--base-dir",
      "/nonexistent",
      "--host",
      "0.0.0.0",
      "--lan",
    ]).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.flip,
    );
    expect(error).toMatchObject({
      userMessage: expect.stringContaining("--host, --lan can't work here."),
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        Layer.fresh(TestConsole.layer),
      ),
    ),
  ),
);

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = ["# my settings", "T3CODE_PORT=4000", "export T3CODE_LAN=0", "T3CODE_LAN=1", ""];
  expect(upsertServiceEnv(before.join("\n"), { T3CODE_LAN: "true", T3CODE_HOST: undefined })).toBe(
    ["# my settings", "T3CODE_PORT=4000", "T3CODE_LAN=true", ""].join("\n"),
  );
  expect(upsertServiceEnv("", { T3CODE_LAN: "false" })).toBe("T3CODE_LAN=false\n");
  expect(
    upsertServiceEnv('T3CODE_LAN="a\nb"\nCUSTOM="x\nT3CODE_LAN=y"\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM="x\nT3CODE_LAN=y"\n');
  expect(
    upsertServiceEnv('T3CODE_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}T3CODE_LAN=true\n`, { T3CODE_LAN: "false" })).toBe(
    `${long}T3CODE_LAN=false\n`,
  );
});
