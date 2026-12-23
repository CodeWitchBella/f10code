import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { gatewayAdvice, runningGatewayIsOlder } from "./gatewayAge.ts";
import { updateGateway } from "./gatewayUpdate.ts";

const version = "1.2.3";
const archive = `t3-${version}-linux-x64.tar.gz`;

/** A runtime with a damaged gateway in it, and a release feed whose files count their downloads. */
const setup = Effect.fn(function* (
  answers: ReadonlyArray<string | undefined>,
  options: { readonly published?: boolean; readonly gateway?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gateway-update-" });
  const versionDir = path.join(baseDir, "runtime", "versions", version);
  yield* fs.makeDirectory(versionDir, { recursive: true });
  yield* fs.writeFileString(path.join(versionDir, "t3"), "running");
  if (options.gateway !== false) {
    yield* fs.writeFileString(path.join(versionDir, "f10-gateway"), "damaged");
  }
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(archive)),
  );
  const requests: Array<string> = [];
  const staged: Array<string> = [];
  const files = Effect.gen(function* () {
    const names = (yield* fs.readDirectory(versionDir)).sort();
    const read = (name: string) => fs.readFileString(path.join(versionDir, name));
    return Object.fromEntries(
      yield* Effect.forEach(names, (name) =>
        Effect.map(read(name), (content) => [name, content] as const),
      ),
    );
  });
  yield* updateGateway({
    baseDir,
    version,
    releaseBaseUrl: "https://releases.example",
    stage: (named) =>
      Effect.sync(() => {
        const reason = answers[staged.push(named) - 1];
        return reason === undefined
          ? { version, result: "current" }
          : { version, result: "refused", reason };
      }),
  }).pipe(
    Effect.exit,
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const name = new URL(request.url).pathname.split("/").at(-1)!;
        requests.push(name);
        const body =
          name === "SHA256SUMS"
            ? `${Buffer.from(digest).toString("hex")}  ${archive}\n`
            : name === archive
              ? archive
              : `${name} ${requests.filter((other) => other === name).length}`;
        const status = options.published === false ? 404 : 200;
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status })));
      }),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.gen(function* () {
          const target = input.args[input.args.indexOf("-C") + 1]!;
          yield* fs.writeFileString(path.join(target, "t3"), "unpacked");
          yield* fs.writeFileString(path.join(target, "f10-gateway"), "whole");
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }).pipe(Effect.orDie),
    }),
  );
  return { requests, staged, files: yield* files };
});

it.layer(NodeServices.layer)("updateGateway", (it) => {
  it.effect("puts the signed release beside the gateway and names it", () =>
    Effect.gen(function* () {
      const { requests, staged, files } = yield* setup([undefined]);
      assert.deepStrictEqual(staged, [version]);
      assert.deepStrictEqual(requests, ["gateway-release.json", "gateway-release.json.sig"]);
      assert.deepStrictEqual(files, {
        "f10-gateway": "damaged",
        "gateway-release.json": "gateway-release.json 1",
        "gateway-release.json.sig": "gateway-release.json.sig 1",
        t3: "running",
      });
    }),
  );

  it.effect("replaces only a damaged gateway in the runtime this server runs from", () =>
    Effect.gen(function* () {
      const { staged, files } = yield* setup(["hash", undefined]);
      assert.strictEqual(staged.length, 2);
      assert.strictEqual(files["f10-gateway"], "whole");
      assert.strictEqual(files.t3, "running");
    }),
  );

  it.effect("fetches a signature that did not check out once more, and no more than that", () =>
    Effect.gen(function* () {
      const { staged, files } = yield* setup(["signature", "signature", undefined]);
      assert.strictEqual(staged.length, 2);
      assert.strictEqual(files["gateway-release.json.sig"], "gateway-release.json.sig 2");
    }),
  );

  it.effect("stages nothing for a release without a signature or a runtime without a gateway", () =>
    Effect.gen(function* () {
      const unsigned = yield* setup([], { published: false });
      assert.deepStrictEqual(unsigned.staged, []);
      assert.deepStrictEqual(unsigned.requests, ["gateway-release.json"]);
      const elsewhere = yield* setup([], { gateway: false });
      assert.deepStrictEqual([elsewhere.staged, elsewhere.requests], [[], []]);
    }),
  );
});

it.layer(NodeServices.layer)("an archive install's gateway", (it) => {
  const old = "0.1.16-nightly.20261223.876";
  const current = "0.1.16-nightly.20261223.906";
  const next = "0.1.16-nightly.20261224.950";
  const sha256 = Effect.fn(function* (text: string) {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    );
    return Buffer.from(digest).toString("hex");
  });

  it.effect("is called older only when the installer has to replace it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "f10-gateway-age-" });
      const baseDir = path.join(home, ".f10");
      const write = (file: string, text: string) =>
        fs
          .makeDirectory(path.dirname(path.join(baseDir, file)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(baseDir, file), text)));
      yield* write(`runtime/versions/${old}/f10-gateway`, "old gateway");
      yield* write(`runtime/versions/${current}/f10-gateway`, "current gateway");
      yield* write("gateway/bin/f10-gateway", "old gateway");
      const oldHash = yield* sha256("old gateway");
      const running = `build-${oldHash.slice(0, 12)}`;

      const isOlder = (version: string, gatewayVersion: string) =>
        runningGatewayIsOlder({ baseDir, version, gatewayVersion });
      assert.isTrue(yield* isOlder(current, running));
      // What gateways called themselves before they hashed their own file.
      assert.isTrue(yield* isOlder(current, "0.1.0"));
      assert.isFalse(yield* isOlder(old, running));
      // A signed gateway knows by itself, and no runtime of this version is another kind of install.
      assert.isFalse(yield* isOlder(current, old));
      assert.isFalse(yield* isOlder(next, running));
      // After a downgrade the newer gateway stays.
      const newer = `build-${(yield* sha256("current gateway")).slice(0, 12)}`;
      assert.isFalse(yield* isOlder(old, newer));

      const adviceFor = (gatewayVersion: string) =>
        gatewayAdvice({
          baseDir,
          version: current,
          entryPath: path.join(baseDir, "runtime/versions", current, "t3"),
          releaseBaseUrl: undefined,
          restart: "f10 service restart",
          gatewayVersion,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const advice = adviceFor(running);
      assert.deepStrictEqual((yield* advice)?.split("\n").slice(1), [
        `  curl -fsSL https://f10code.app/install.sh | T3CODE_VERSION=${current} sh`,
        "  f10 service restart",
      ]);
      // One that takes signed releases wrote this record.
      yield* write("gateway/update.json", `{"current":{"sha256":"${oldHash}"}}`);
      assert.isUndefined(yield* advice);
      // The installer ran, the restart is still to come.
      yield* write("gateway/bin/f10-gateway", "current gateway");
      for (const gatewayVersion of [running, "0.1.0"]) {
        const lines = (yield* adviceFor(gatewayVersion))?.split("\n");
        assert.deepStrictEqual(lines?.slice(1), ["  f10 service restart"]);
      }
      assert.isUndefined(yield* adviceFor(newer));
    }),
  );
});
