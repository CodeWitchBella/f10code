// @effect-diagnostics nodeBuiltinImport:off - gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { CLAUDE_RELEASES } from "@t3tools/vm-firecracker/claude";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { AGENT_SDK_VERSION, SDK_CLAUDE } from "./guestClaude.ts";
import * as VmClaude from "./VmClaude.ts";

const hasSquashfsTools = (process.env.PATH ?? "").split(":").some((directory) => {
  try {
    NodeFS.accessSync(NodePath.join(directory, "mksquashfs"), NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

const BINARY = "claude binary\n";
const BINARY_SHA256 = "0601b220a51061d3b72592ddf110faeb5475f5fb2716c7750fc47fa0dfb485be";
const manifest = (version: string, tested: ReadonlyArray<string>) =>
  JSON.stringify({
    version,
    platforms: { "linux-x64": { checksum: BINARY_SHA256 } },
    sdkCompat: { testedWrapperVersions: tested },
  });

// 9.9.1 was tested with this server's SDK, 9.9.2 wasn't, and 9.9.3 can't be reached.
const requests: Array<string> = [];
const releases = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) => {
    requests.push(request.url);
    const body = {
      [`${CLAUDE_RELEASES}/9.9.1/manifest.json`]: manifest("9.9.1", [AGENT_SDK_VERSION]),
      [`${CLAUDE_RELEASES}/9.9.1/linux-x64/claude`]: BINARY,
      [`${CLAUDE_RELEASES}/9.9.2/manifest.json`]: manifest("9.9.2", ["0.0.1"]),
    }[request.url];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(body ?? "not found", { status: body === undefined ? 404 : 200 }),
      ),
    );
  }),
);

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "vm-claude-test-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto, releases)),
);

// A T3 home whose store already holds the SDK's pin and `others`.
const store = Effect.fn(function* (others: ReadonlyArray<string> = []) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).baseDir, "vm", "claude");
  yield* fs.makeDirectory(directory, { recursive: true });
  for (const version of [SDK_CLAUDE.version, ...others]) {
    yield* fs.writeFileString(path.join(directory, `${version}.sqfs`), "drive\n");
  }
  return {
    drive: (version: string) => path.join(directory, `${version}.sqfs`),
    drives: fs.readDirectory(directory).pipe(Effect.map((names) => names.toSorted())),
  };
});

describe.runIf(hasSquashfsTools)("VmClaude", () => {
  it.layer(layer)((it) => {
    it.effect("runs the instance's host version when it was tested with this SDK", () =>
      Effect.gen(function* () {
        requests.length = 0;
        const home = yield* store();
        const hostVersions: Record<string, string | null> = {
          tested: "9.9.1",
          untested: "9.9.2",
          unreachable: "9.9.3",
          unknown: null,
        };
        const claude = yield* VmClaude.make;
        yield* claude.bind({
          versionFor: (threadId) => Effect.succeed(hostVersions[threadId] ?? null),
          versions: Stream.empty,
        });

        assert.equal(yield* claude.driveFor(ThreadId.make("tested")), home.drive("9.9.1"));
        assert.equal(yield* claude.driveFor(ThreadId.make("tested")), home.drive("9.9.1"));
        for (const thread of ["untested", "unreachable", "unknown"]) {
          assert.equal(
            yield* claude.driveFor(ThreadId.make(thread)),
            home.drive(SDK_CLAUDE.version),
          );
        }
        assert.deepStrictEqual(requests, [
          `${CLAUDE_RELEASES}/9.9.1/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.1/linux-x64/claude`,
          `${CLAUDE_RELEASES}/9.9.2/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.3/manifest.json`,
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("prepares a new host version ahead of boots and drops versions no one runs", () =>
      Effect.gen(function* () {
        const home = yield* store(["9.9.0"]);
        const prepared = yield* Deferred.make<void>();
        const claude = yield* VmClaude.make;
        yield* claude.bind({
          versionFor: () => Effect.succeed(null),
          // The second part is pulled once the first change was prepared.
          versions: Stream.concat(
            Stream.make(["9.9.1"]),
            Stream.fromEffect(Deferred.succeed(prepared, undefined)).pipe(Stream.drain),
          ),
        });
        yield* Deferred.await(prepared);

        assert.deepStrictEqual(yield* home.drives, [`${SDK_CLAUDE.version}.sqfs`, "9.9.1.sqfs"]);
      }).pipe(Effect.scoped),
    );

    it.effect("prepares nothing on a server whose VM threads never ran", () =>
      Effect.gen(function* () {
        requests.length = 0;
        const prepared = yield* Deferred.make<void>();
        const claude = yield* VmClaude.make;
        yield* claude.bind({
          versionFor: () => Effect.succeed(null),
          versions: Stream.concat(
            Stream.make(["9.9.1"]),
            Stream.fromEffect(Deferred.succeed(prepared, undefined)).pipe(Stream.drain),
          ),
        });
        yield* Deferred.await(prepared);

        assert.deepStrictEqual(requests, []);
      }).pipe(Effect.scoped),
    );
  });
});
