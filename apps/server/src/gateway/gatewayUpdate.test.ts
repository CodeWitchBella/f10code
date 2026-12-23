import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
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
