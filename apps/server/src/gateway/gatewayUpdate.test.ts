import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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
  const nightly = "0.1.16-nightly.20261230.990";
  const stable = "0.1.16-f10.950";
  const later = "0.1.16-nightly.20261231.999";
  const sha256 = Effect.fn(function* (text: string) {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    );
    return Buffer.from(digest).toString("hex");
  });
  const reinstall = (version: string, settings = "") => [
    `  curl -fsSL https://dl.f10code.app/install.sh | T3CODE_VERSION=${version} ${settings}sh`,
    "  f10 service restart",
  ];

  it.effect("is called older only when that is known, and gets the command only then", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "f10-gateway-age-" });
      const baseDir = path.join(home, ".f10");
      const write = (file: string, text: string) =>
        fs
          .makeDirectory(path.dirname(path.join(baseDir, file)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(baseDir, file), text)));
      const install = Effect.fn(function* (text: string, version: string) {
        yield* write("gateway/bin/f10-gateway", text);
        yield* write("gateway/bin/installed-version", `${yield* sha256(text)} ${version}\n`);
      });
      const advise = (version: string, more: Partial<Parameters<typeof gatewayAdvice>[0]> = {}) =>
        gatewayAdvice({
          baseDir,
          version,
          entryPath: path.join(baseDir, "runtime/versions", version, "t3"),
          releaseBaseUrl: undefined,
          restart: { command: "f10 service restart" },
          ...more,
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.map((text) => text?.split("\n")),
        );

      yield* write(`runtime/versions/${later}/f10-gateway`, "later gateway");
      yield* write(`runtime/versions/${stable}/f10-gateway`, "stable gateway");
      yield* install("nightly gateway", nightly);
      assert.deepStrictEqual((yield* advise(later))?.slice(1), reinstall(later));
      // Back from Nightly to Stable, with the nightly's own folder pruned.
      const unknown = yield* advise(stable);
      assert.strictEqual(unknown?.length, 1);
      assert.include(unknown?.[0], "can't tell whether");
      // The same track says for sure which is newer.
      yield* install("nightly gateway", "0.1.16-f10.990");
      assert.isUndefined(yield* advise(stable));
      // A record from before the file was replaced says nothing about it.
      yield* write("gateway/bin/f10-gateway", "unknown gateway");
      assert.strictEqual((yield* advise(later))?.length, 1);

      yield* install("nightly gateway", nightly);
      const mirror = { releaseBaseUrl: "https://user:secret@mirror.example/f10" };
      const lacking = yield* advise(later, mirror);
      assert.include(lacking?.[1], "T3CODE_RELEASE_BASE_URL");
      assert.deepStrictEqual(lacking?.slice(2), reinstall(later));

      // The installer ran, the restart is still to come.
      const old = `build-${(yield* sha256("nightly gateway")).slice(0, 12)}`;
      yield* install("later gateway", later);
      for (const gatewayVersion of [old, "0.1.0"]) {
        const lines = yield* advise(later, { gatewayVersion });
        assert.deepStrictEqual(lines?.slice(1), ["  f10 service restart"]);
      }
      const current = `build-${(yield* sha256("later gateway")).slice(0, 12)}`;
      assert.isUndefined(yield* advise(later, { gatewayVersion: current }));

      // A signed gateway updates itself, also before its first start.
      const signed = yield* sha256("signed gateway");
      yield* write("gateway/bin/f10-gateway", "signed gateway");
      yield* write(
        "gateway/bin/gateway-release.json",
        JSON.stringify({ version: nightly, files: [{ sha256: signed }] }),
      );
      assert.isUndefined(yield* advise(later));
      assert.deepStrictEqual((yield* advise(later, { gatewayVersion: stable }))?.slice(1), [
        "  f10 service restart",
      ]);
      assert.isUndefined(yield* advise(later, { gatewayVersion: nightly }));
      // A later gateway was taken back: only the installer gets it in again.
      const failed = yield* advise(later, { gatewayVersion: nightly, warnings: ["update_failed"] });
      assert.deepStrictEqual(failed?.slice(1), reinstall(later));
      // The fenced server can cause these: they must never bring back an older gateway.
      const older = "0.1.16-nightly.20261229.980";
      for (const warning of ["update_failed", "node_incompatible"] as const) {
        const more = { gatewayVersion: nightly, warnings: [warning] };
        for (const version of [older, stable]) {
          const lines = yield* advise(version, more);
          assert.strictEqual(lines?.length, 1);
          assert.include(lines?.[0], version === older ? "Keep it" : "can't tell whether");
        }
      }

      const isOlder = (gatewayVersion: string) =>
        runningGatewayIsOlder({ baseDir, version: later, gatewayVersion });
      assert.isTrue(yield* isOlder("0.1.0"));
      assert.isFalse(yield* isOlder(old));
    }),
  );
});
