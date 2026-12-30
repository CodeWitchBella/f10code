#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export class CliArchiveSmokeError extends Schema.TaggedError<CliArchiveSmokeError>()(
  "CliArchiveSmokeError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `CLI archive smoke test failed while ${this.step}: ${this.detail}`;
  }
}

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runExecutable = Effect.fn("runExecutable")(function* (
  executable: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, args, {
      cwd,
      // Isolate system Node and inherited launcher context from the archive smoke check.
      env: { PATH: "", HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd },
      extendEnv: false,
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
});

const decodeStatus = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ fence: Schema.String })),
);

const decodeRuntimeState = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int })),
);

/** The TCP ports `pid` listens on, in its own network namespace, which a scan of the host misses. */
const tcpListeners = Effect.fn("tcpListeners")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const proc = `/proc/${String(pid)}`;
  const held = new Set<string>();
  for (const fd of yield* fs.readDirectory(`${proc}/fd`)) {
    held.add(yield* fs.readLink(`${proc}/fd/${fd}`).pipe(Effect.orElseSucceed(() => "")));
  }
  const ports: Array<number> = [];
  for (const table of ["tcp", "tcp6"]) {
    const rows = (yield* fs.readFileString(`${proc}/net/${table}`)).split("\n").slice(1);
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      // pasta mirrors the host's loopback ports in there, so only sockets the process holds count.
      if (fields[3] !== "0A" || !held.has(`socket:[${fields[9]}]`)) continue;
      ports.push(Number.parseInt(fields[1]?.split(":")[1] ?? "", 16));
    }
  }
  return ports;
});

const READY_LOG = "f10-gateway: first start: environment pinned";
const REFUSED_LOG = "f10-gateway: refusing to start: Node can't be fenced on this host";

/**
 * Packaged Linux `t3 serve` runs only under f10-gateway, fenced where the host can't reach it, so
 * readiness is Node's HELLO in the gateway log and the full fence in its admin `status`. The host
 * must be a supported one (pasta, and user namespaces or the `.deb`'s AppArmor profile).
 * `installed` is the `f10code-server` package's dir: its `t3` and gateway, the archive's bytes.
 */
const smokeLinuxServe = Effect.fn("smokeLinuxServe")(function* (input: {
  readonly contentDir: string;
  readonly executable: string;
  readonly scratch: string;
  readonly installed: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  // The gateway refuses a --state path through a symbolic link, and Node passes it unresolved.
  const home = path.join(yield* fs.realPath(input.scratch), "home");
  yield* fs.makeDirectory(home, { recursive: true });
  const env = {
    PATH: "",
    HOME: home,
    TMPDIR: input.scratch,
    T3CODE_HOME: home,
    T3CODE_TELEMETRY_ENABLED: "false",
    // The fence keeps pasta's files and Node's resolv.conf in the user's runtime dir.
    ...(environment.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: environment.XDG_RUNTIME_DIR } : {}),
  };
  const serve = Effect.fn("serve")(function* (
    executable: string,
    until: (output: string) => boolean,
  ) {
    const server = yield* spawner.spawn(
      ChildProcess.make(executable, ["serve", "--no-browser"], {
        cwd: input.contentDir,
        env,
        extendEnv: false,
      }),
    );
    let output = "";
    const append = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Effect.sync(() => void (output += chunk))),
      );
    yield* Effect.forkScoped(
      Effect.all([append(server.stdout), append(server.stderr)], { concurrency: 2 }),
    );
    const exited = yield* Effect.forkScoped(server.exitCode.pipe(Effect.map(Number)));
    const seen = Effect.gen(function* () {
      while (!until(output)) yield* Effect.sleep(Duration.millis(200));
    });
    const outcome = yield* Effect.raceFirst(
      Fiber.join(exited).pipe(Effect.map((code) => ({ exitCode: Option.some(code) }))),
      seen.pipe(Effect.as({ exitCode: Option.none<number>() })),
    ).pipe(Effect.timeout(Duration.seconds(60)), Effect.option);
    return {
      outcome,
      output: () => output,
      stop: Effect.gen(function* () {
        // `t3` exec'd the gateway with the same PID; SIGTERM stops Node and pasta with it.
        yield* server.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
        yield* Fiber.join(exited).pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
      }),
    };
  });

  const missing = yield* serve(input.executable, () => false);
  yield* missing.stop;
  const refusedMissing = Option.flatMap(missing.outcome, (outcome) => outcome.exitCode);
  if (
    !Option.isSome(refusedMissing) ||
    refusedMissing.value === 0 ||
    !missing.output().includes("f10-gateway is not installed")
  ) {
    return yield* new CliArchiveSmokeError({
      step: "serving without f10-gateway",
      detail: `expected a refusal naming f10-gateway\n${missing.output()}`,
    });
  }

  const state = path.join(home, "gateway");
  let executable = input.executable;
  let gateway: string;
  if (Option.isSome(input.installed)) {
    // The package's t3 runs its own gateway beside it (gatewayEntry.ts runningFromDeb).
    for (const name of ["t3", "f10-gateway"]) {
      const shipped = yield* fs.readFile(path.join(input.contentDir, name));
      const packaged = yield* fs.readFile(path.join(input.installed.value, name));
      if (Buffer.compare(shipped, packaged) !== 0) {
        return yield* new CliArchiveSmokeError({
          step: "checking the installed package",
          detail: `${path.join(input.installed.value, name)} differs from the archive's ${name}`,
        });
      }
    }
    executable = path.join(input.installed.value, "t3");
    gateway = path.join(input.installed.value, "f10-gateway");
  } else {
    // Where install.sh puts it: <home>/gateway/bin, inside the 0700 state dir the fence hides.
    gateway = path.join(state, "bin", "f10-gateway");
    yield* fs.makeDirectory(path.dirname(gateway), { recursive: true, mode: 0o700 });
    yield* fs.chmod(state, 0o700);
    yield* fs.copyFile(path.join(input.contentDir, "f10-gateway"), gateway);
    yield* fs.chmod(gateway, 0o755);
  }

  const gated = yield* serve(
    executable,
    (output) => output.includes(READY_LOG) || output.includes(REFUSED_LOG),
  );
  const output = gated.output();
  if (!output.includes(READY_LOG)) {
    yield* gated.stop;
    const exitCode = Option.flatMap(gated.outcome, (outcome) => outcome.exitCode);
    return yield* new CliArchiveSmokeError({
      step: `serving under ${gateway}`,
      detail: output.includes(REFUSED_LOG)
        ? `the gateway can't fence Node on this host, which a supported host must allow\n${output}`
        : Option.isSome(exitCode)
          ? `it exited with code ${exitCode.value} before Node's HELLO reached the gateway\n${output}`
          : `Node's HELLO never reached the gateway within 60s\n${output}`,
    });
  }
  const status = yield* spawner
    .string(
      ChildProcess.make(gateway, ["status", "--state", state, "--json"], {
        env: { PATH: "", HOME: home },
        extendEnv: false,
      }),
    )
    .pipe(Effect.onError(() => gated.stop));
  // Dev servers keep a TCP port, so nothing before a release shows these two.
  const listening = yield* Effect.gen(function* () {
    const statePath = path.join(home, "userdata", "server-runtime.json");
    while (!(yield* fs.exists(statePath))) yield* Effect.sleep(Duration.millis(200));
    const { pid } = yield* decodeRuntimeState(yield* fs.readFileString(statePath));
    const project = path.join(home, "smoke-project");
    yield* fs.makeDirectory(project);
    const cli = (args: ReadonlyArray<string>) =>
      spawner.string(ChildProcess.make(executable, args, { env, extendEnv: false }));
    yield* cli(["project", "add", project]);
    const threads = yield* cli(["thread", "list", "--project", project, "--json"]);
    return { ports: yield* tcpListeners(pid), threads };
  }).pipe(
    Effect.timeout(Duration.seconds(60)),
    Effect.mapError(
      (cause) =>
        new CliArchiveSmokeError({
          step: "reaching the server over the command line's socket",
          detail: `${String(cause)}\n${gated.output()}`,
        }),
    ),
    Effect.ensuring(gated.stop),
  );
  if (listening.ports.length > 0 || !listening.threads.trimStart().startsWith("[")) {
    return yield* new CliArchiveSmokeError({
      step: "listening on the command line's socket only",
      detail: `TCP ports: ${listening.ports.join(", ") || "none"}; thread list: ${listening.threads}\n${gated.output()}`,
    });
  }
  const fence = yield* decodeStatus(status).pipe(
    Effect.orElseSucceed(() => ({ fence: `unreadable: ${status}` })),
  );
  if (fence.fence !== "full") {
    return yield* new CliArchiveSmokeError({
      step: "asking f10-gateway status",
      detail: `fence ${fence.fence}\n${output}`,
    });
  }
  return `${executable} serve ran under ${gateway}, fenced and without a TCP port, and Node's HELLO reached it`;
});

const smokeCliArchive = Effect.fn("smokeCliArchive")(function* (input: {
  readonly archive: string;
  readonly expectVersion: string;
  readonly installed: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectory({ prefix: "t3-cli-smoke-" });
  // Windows can briefly retain executable locks; cleanup retries but must not fail a successful smoke check.
  yield* Effect.addFinalizer(() =>
    fs.remove(scratch, { recursive: true }).pipe(
      Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
      Effect.catch((error) =>
        Effect.logWarning(`[cli-smoke] could not remove ${scratch}: ${error.message}`),
      ),
    ),
  );

  // Windows bsdtar reads zip; Git Bash's GNU tar does not.
  const tar = platform === "win32" ? windowsSystemTar() : "tar";
  const extract = yield* spawner
    .spawn(ChildProcess.make(tar, ["-xf", input.archive, "-C", scratch]))
    .pipe(Effect.flatMap((child) => child.exitCode));
  if (Number(extract) !== 0) {
    return yield* new CliArchiveSmokeError({
      step: "extracting the archive",
      detail: `tar exited with ${String(extract)}`,
    });
  }
  const [root] = yield* fs.readDirectory(scratch);
  if (root === undefined) {
    return yield* new CliArchiveSmokeError({
      step: "extracting the archive",
      detail: "the archive was empty",
    });
  }
  const contentDir = path.join(scratch, root);
  const executable = path.join(contentDir, platform === "win32" ? "t3.exe" : "t3");
  const bundledLibatomic = path.join(contentDir, "lib/libatomic.so.1");
  for (const required of [
    executable,
    path.join(contentDir, "client/index.html"),
    path.join(contentDir, "client/.vite/manifest.json"),
    ...(platform === "linux"
      ? [bundledLibatomic, `${bundledLibatomic}.LICENSE`, path.join(contentDir, "f10-gateway")]
      : []),
  ]) {
    if (!(yield* fs.exists(required))) {
      return yield* new CliArchiveSmokeError({
        step: "checking the archive layout",
        detail: `missing ${path.relative(contentDir, required)}`,
      });
    }
  }

  // The runner has libatomic installed; fresh Ubuntu servers do not.
  if (platform === "linux") {
    const ldd = yield* spawner.string(ChildProcess.make("ldd", [executable]));
    // Older glibc prints the path as given, newer prints it resolved; compare both resolved.
    const loaded = /libatomic\.so\.1 => (\/.*) \(0x[0-9a-f]+\)/.exec(ldd)?.[1];
    if (
      loaded === undefined ||
      (yield* fs.realPath(loaded)) !== (yield* fs.realPath(bundledLibatomic))
    ) {
      return yield* new CliArchiveSmokeError({
        step: "checking that t3 loads the bundled libatomic",
        detail: ldd,
      });
    }
  }

  const version = yield* runExecutable(executable, ["--version"], contentDir);
  if (version.exitCode !== 0 || !version.stdout.includes(input.expectVersion)) {
    return yield* new CliArchiveSmokeError({
      step: "running --version",
      detail: `exit ${String(version.exitCode)}\n${version.stdout}${version.stderr}`,
    });
  }

  // The service launcher loads outside the embedded CLI; without T3CODE_HOME it exits right away.
  const launcher = yield* runExecutable(executable, ["__service-launcher"], contentDir);
  if (launcher.exitCode !== 1 || !launcher.stderr.includes("T3CODE_HOME is required")) {
    return yield* new CliArchiveSmokeError({
      step: "running __service-launcher",
      detail: `exit ${String(launcher.exitCode)}\n${launcher.stdout}${launcher.stderr}`,
    });
  }

  if (platform === "linux") {
    const served = yield* smokeLinuxServe({
      contentDir,
      executable,
      scratch,
      installed: input.installed,
    });
    yield* Effect.log(`[cli-smoke] ${root}: --version and __service-launcher passed; ${served}.`);
    return;
  }

  const net = yield* NetService.NetService;
  const port = yield* net.findAvailablePort(47700);
  const home = path.join(scratch, "home");
  const server = yield* spawner.spawn(
    ChildProcess.make(
      executable,
      ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
      {
        cwd: contentDir,
        env: {
          PATH: "",
          HOME: home,
          USERPROFILE: home,
          TMPDIR: scratch,
          TEMP: scratch,
          T3CODE_HOME: home,
          // The archive has a release channel built in, so its events would
          // look like a real new install.
          T3CODE_TELEMETRY_ENABLED: "false",
        },
        extendEnv: false,
      },
    ),
  );
  const output = yield* Effect.forkScoped(
    Effect.all([collect(server.stdout), collect(server.stderr)]),
  );
  const httpClient = yield* HttpClient.HttpClient;
  // Probes can hang during server initialization; bound each request as SSH readiness does.
  const probe = httpClient.execute(HttpClientRequest.get(`http://127.0.0.1:${String(port)}/`)).pipe(
    Effect.map((response) => response.status === 200),
    Effect.timeout(Duration.seconds(2)),
    Effect.orElseSucceed(() => false),
  );
  const pollUntilReady = Effect.gen(function* () {
    while (!(yield* probe)) {
      yield* Effect.sleep(Duration.millis(250));
    }
    return true;
  });
  const ready = yield* pollUntilReady.pipe(
    Effect.timeout(Duration.seconds(30)),
    Effect.orElseSucceed(() => false),
  );
  yield* server.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
  yield* server.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
  const [stdout, stderr] = yield* Fiber.join(output).pipe(
    Effect.timeout(Duration.seconds(5)),
    Effect.orElseSucceed(() => ["", ""] as const),
  );
  if (!ready) {
    return yield* new CliArchiveSmokeError({
      step: "serving from the extracted archive",
      detail: `no 200 from / within 30s\n${stdout}${stderr}`,
    });
  }
  yield* Effect.log(
    `[cli-smoke] ${root}: --version and __service-launcher passed, and serve answered on ${String(port)}.`,
  );
});

const command = Command.make(
  "smoke-cli-archive",
  {
    archive: Flag.String("archive"),
    expectVersion: Flag.String("expect-version"),
    installed: Flag.String("installed").pipe(
      Flag.withDescription(
        "Linux: the installed f10code-server package's dir (/usr/lib/f10code-server), whose t3 and f10-gateway must be the archive's; serve runs from there.",
      ),
      Flag.optional,
    ),
  },
  (input) => smokeCliArchive(input).pipe(Effect.scoped),
).pipe(Command.withDescription("Extract a CLI archive and run its executable."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Logger.layer([Logger.consolePretty()]),
        NodeServices.layer,
        NetService.layer,
        FetchHttpClient.layer,
      ),
    ),
    NodeRuntime.runMain,
  );
}
