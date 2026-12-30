// oxlint-disable effecttsgo/node-builtin-import -- gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VmId } from "@t3tools/contracts/vm";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  CLAUDE_RELEASES,
  ClaudeReleaseVerifier,
  GUEST_CLAUDE_PLATFORM,
} from "@t3tools/vm-firecracker/claude";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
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
    platforms: {
      "linux-x64": { checksum: BINARY_SHA256 },
      "linux-arm64": { checksum: BINARY_SHA256 },
    },
    sdkCompat: { testedWrapperVersions: tested },
  });

// Stands in for Anthropic's key, which only signs real releases.
const sign = (manifest: string) => `signed ${manifest}`;
const verifier = Layer.succeed(
  ClaudeReleaseVerifier,
  (manifest, signature) => signature === sign(new TextDecoder().decode(manifest)),
);
const release = (version: string, tested: ReadonlyArray<string>) => {
  const body = manifest(version, tested);
  return {
    [`${CLAUDE_RELEASES}/${version}/manifest.json`]: body,
    [`${CLAUDE_RELEASES}/${version}/manifest.json.sig`]: sign(body),
  };
};

// 9.9.1 was tested with this server's SDK, 9.9.2 wasn't, 9.9.3 can't be reached, 9.9.4 isn't
// signed, 9.9.5's signature is briefly unavailable, and 9.9.6's binary isn't the one signed.
const requests: Array<string> = [];
const releases = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) => {
    requests.push(request.url);
    const body = {
      ...release("9.9.1", [AGENT_SDK_VERSION]),
      [`${CLAUDE_RELEASES}/9.9.1/${GUEST_CLAUDE_PLATFORM}/claude`]: BINARY,
      ...release("9.9.2", ["0.0.1"]),
      [`${CLAUDE_RELEASES}/9.9.4/manifest.json`]: manifest("9.9.4", [AGENT_SDK_VERSION]),
      [`${CLAUDE_RELEASES}/9.9.5/manifest.json`]: manifest("9.9.5", [AGENT_SDK_VERSION]),
      ...release("9.9.6", [AGENT_SDK_VERSION]),
      [`${CLAUDE_RELEASES}/9.9.6/${GUEST_CLAUDE_PLATFORM}/claude`]: "tampered\n",
    }[request.url];
    const status = request.url.endsWith("9.9.5/manifest.json.sig")
      ? 503
      : body === undefined
        ? 404
        : 200;
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(body ?? "unavailable", { status })),
    );
  }),
);

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "vm-claude-test-" }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      Digest.layerWebCrypto,
      releases,
      verifier,
      ServerSettings.layerTest(),
    ),
  ),
);

// A T3 home whose store already holds the SDK's pin and `others`.
const store = Effect.fn(function* (others: ReadonlyArray<string> = []) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).baseDir, "vm", "claude");
  yield* fs.makeDirectory(directory, { recursive: true });
  for (const version of [SDK_CLAUDE.version, ...others]) {
    yield* fs.writeFileString(path.join(directory, `${version}.verified.sqfs`), "drive\n");
  }
  return {
    drive: (version: string) => path.join(directory, `${version}.verified.sqfs`),
    // A drive made before releases' signatures were checked.
    legacy: (version: string) =>
      fs.writeFileString(path.join(directory, `${version}.sqfs`), "drive\n"),
    drives: fs.readDirectory(directory).pipe(Effect.map((names) => names.toSorted())),
  };
});

describe.runIf(hasSquashfsTools)("VmClaude", () => {
  it.layer(layer)((it) => {
    it.effect("runs the instance's host version when it was tested with this SDK and signed", () =>
      Effect.gen(function* () {
        requests.length = 0;
        const home = yield* store();
        const hostVersions: Record<string, string | null> = {
          tested: "9.9.1",
          untested: "9.9.2",
          unreachable: "9.9.3",
          unknown: null,
          unsigned: "9.9.4",
          unavailableSignature: "9.9.5",
          mismatched: "9.9.6",
          beforeSignatures: "2.1.88",
        };
        const claude = yield* VmClaude.make;
        yield* claude.bind({
          driverFor: (vmId) =>
            Effect.succeed(vmId === "noProvider" ? null : ProviderDriverKind.make("claudeAgent")),
          versionFor: (threadId) => Effect.succeed(hostVersions[threadId] ?? null),
          versions: Stream.empty,
          userConfigDirFor: () => Effect.succeed(null),
        });

        assert.equal(yield* claude.driveFor(VmId.make("tested")), home.drive("9.9.1"));
        assert.equal(yield* claude.driveFor(VmId.make("tested")), home.drive("9.9.1"));
        for (const thread of [
          "untested",
          "unreachable",
          "unknown",
          "unavailableSignature",
          "beforeSignatures",
        ]) {
          assert.equal(yield* claude.driveFor(VmId.make(thread)), home.drive(SDK_CLAUDE.version));
        }
        for (const [thread, reason] of [
          ["unsigned", "signature"],
          ["mismatched", "checksum"],
        ] as const) {
          const error = yield* Effect.flip(claude.driveFor(VmId.make(thread)));
          assert.equal(error._tag === "VmClaudeUntrustedError" && error.reason, reason);
        }
        // Another agent's drive would also cost a sleeping VM its memory.
        const refused = yield* Effect.flip(claude.driveFor(VmId.make("noProvider")));
        assert.equal(refused._tag, "VmAgentUnknownError");
        assert.deepStrictEqual(requests, [
          `${CLAUDE_RELEASES}/9.9.1/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.1/manifest.json.sig`,
          `${CLAUDE_RELEASES}/9.9.1/${GUEST_CLAUDE_PLATFORM}/claude`,
          `${CLAUDE_RELEASES}/9.9.2/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.2/manifest.json.sig`,
          `${CLAUDE_RELEASES}/9.9.3/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.5/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.5/manifest.json.sig`,
          `${CLAUDE_RELEASES}/9.9.4/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.4/manifest.json.sig`,
          `${CLAUDE_RELEASES}/9.9.6/manifest.json`,
          `${CLAUDE_RELEASES}/9.9.6/manifest.json.sig`,
          `${CLAUDE_RELEASES}/9.9.6/${GUEST_CLAUDE_PLATFORM}/claude`,
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("prepares a new host version ahead of boots and drops versions no one runs", () =>
      Effect.gen(function* () {
        const home = yield* store(["9.9.0"]);
        yield* home.legacy("9.9.1");
        const prepared = yield* Deferred.make<void>();
        // While an instance's version is unknown, the others' are prepared but nothing is dropped.
        const first = yield* Ref.make<ReadonlyArray<string>>([]);
        // A boot was handed 9.9.0 just before that, and opens it later.
        const booting = yield* Ref.make<ReadonlyArray<string>>([]);
        const claude = yield* VmClaude.make;
        yield* claude.bind({
          driverFor: () => Effect.succeed(ProviderDriverKind.make("claudeAgent")),
          versionFor: () => Effect.succeed("9.9.0"),
          // The second part is pulled once the first change was prepared.
          versions: Stream.concat(
            Stream.make({ versions: ["9.9.1"], complete: false }).pipe(
              Stream.concat(
                Stream.fromEffect(
                  home.drives.pipe(
                    Effect.orDie,
                    Effect.flatMap((at) => Ref.set(first, at)),
                    Effect.andThen(claude.driveFor(VmId.make("booting")).pipe(Effect.orDie)),
                  ),
                ).pipe(Stream.drain),
              ),
              Stream.concat(Stream.make({ versions: ["9.9.1"], complete: true })),
              Stream.concat(
                Stream.fromEffect(
                  home.drives.pipe(
                    Effect.orDie,
                    Effect.flatMap((at) => Ref.set(booting, at)),
                    Effect.andThen(TestClock.adjust("11 minutes")),
                  ),
                ).pipe(Stream.drain),
              ),
              Stream.concat(
                Stream.make({ versions: ["9.9.1", SDK_CLAUDE.version], complete: true }),
              ),
            ),
            Stream.fromEffect(Deferred.succeed(prepared, undefined)).pipe(Stream.drain),
          ),
          userConfigDirFor: () => Effect.succeed(null),
        });
        yield* Deferred.await(prepared);

        const kept = yield* Ref.get(first);
        assert.include(kept, "9.9.0.verified.sqfs");
        assert.include(kept, "9.9.1.verified.sqfs");
        assert.include(yield* Ref.get(booting), "9.9.0.verified.sqfs");
        assert.deepStrictEqual(yield* home.drives, [
          `${SDK_CLAUDE.version}.verified.sqfs`,
          "9.9.1.verified.sqfs",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("hands a VM the user's Claude config only while the setting is on", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "vm-claude-config-" });
        yield* fs.writeFileString(`${configDir}/CLAUDE.md`, "Be brief.\n");
        const thread = VmId.make("thread");
        const userConfigFor = Effect.fn(function* (syncUserConfig: boolean) {
          const claude = yield* VmClaude.make.pipe(
            Effect.provide(ServerSettings.layerTest({ vm: { syncUserConfig } })),
          );
          yield* claude.bind({
            driverFor: () => Effect.succeed(ProviderDriverKind.make("claudeAgent")),
            versionFor: () => Effect.succeed(null),
            versions: Stream.empty,
            userConfigDirFor: () => Effect.succeed(configDir),
          });
          return yield* claude.userConfigFor(thread);
        });

        assert.match(
          (yield* userConfigFor(true)) ?? "",
          /\/vm\/claude\/[0-9a-f]{16}\.user-config$/u,
        );
        assert.isUndefined(yield* userConfigFor(false));
      }).pipe(Effect.scoped),
    );

    it.effect("prepares nothing on a server whose VM threads never ran", () =>
      Effect.gen(function* () {
        requests.length = 0;
        const prepared = yield* Deferred.make<void>();
        const claude = yield* VmClaude.make;
        yield* claude.bind({
          driverFor: () => Effect.succeed(ProviderDriverKind.make("claudeAgent")),
          versionFor: () => Effect.succeed(null),
          versions: Stream.concat(
            Stream.make({ versions: ["9.9.1"], complete: true }),
            Stream.fromEffect(Deferred.succeed(prepared, undefined)).pipe(Stream.drain),
          ),
          userConfigDirFor: () => Effect.succeed(null),
        });
        yield* Deferred.await(prepared);

        assert.deepStrictEqual(requests, []);
      }).pipe(Effect.scoped),
    );
  });
});

it.effect("a boot waits for its instance's first check, but not for one that hangs", () =>
  Effect.gen(function* () {
    const checked = yield* Ref.make(false);
    const changes = yield* PubSub.unbounded<ServerProvider>();
    const getSnapshot = Effect.map(
      Ref.get(checked),
      (done) => ({ version: done ? "9.9.1" : null }) as ServerProvider,
    );
    const instance = {
      snapshot: {
        getSnapshot,
        isAwaitingFirstCheck: Effect.map(Ref.get(checked), (done) => !done),
        streamChanges: Stream.fromPubSub(changes),
      },
    } as unknown as ProviderInstance;
    const version = (saved: string | null) =>
      VmClaude.instanceVersion(instance, Effect.succeed(saved));

    const hung = yield* Effect.forkChild(version("9.9.0"));
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Fiber.join(hung), "9.9.0");

    const waiting = yield* Effect.forkChild(version(null), { startImmediately: true });
    yield* TestClock.adjust("9 seconds");
    yield* Ref.set(checked, true);
    yield* PubSub.publish(changes, yield* getSnapshot);
    assert.equal(yield* Fiber.join(waiting), "9.9.1");
  }).pipe(Effect.scoped),
);
