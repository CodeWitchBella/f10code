import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { loginVmId, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { VmLoginAgentUnavailableError } from "../../vm/VmLoginAgents.ts";
import { AcpVmOpenCodeDrive } from "./AcpVmRegistry.ts";
import { makeAcpVmSignIn } from "./AcpVmSignIn.ts";

const OWNER = "client";
const model: ServerProviderModel = {
  slug: "openai/gpt",
  name: "GPT",
  isCustom: false,
  capabilities: null,
};
const account = (method: "key" | "oauth") =>
  `[{"id":"openai","name":"OpenAI","connections":[{"type":"credential","method":"${method}"}]}]`;

/** What each login VM's disk says to `auth list`. */
const disks = new Map<string, string>();
const layerTest = Layer.mergeAll(
  VmRuntimeFake.layer({
    exec: ({ vmId, command }) => ({
      exitCode: 0,
      stdout: command.includes("list") ? (disks.get(vmId) ?? "[]") : "",
      stderr: "",
    }),
  }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-acp-vm-sign-in-" }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** One instance over several starts of the server. */
const makeInstance = Effect.fnUntraced(function* (name: string) {
  const instanceId = ProviderInstanceId.make(name);
  const vmId = loginVmId(instanceId);
  const runtime = yield* VmRuntime;
  const fake = yield* VmRuntimeFake.FakeVmRuntime;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  /** What the next questions wait for, or fail with. */
  const script: {
    ensure: Effect.Effect<string, VmLoginAgentUnavailableError>;
    models: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
    downloads: number;
  } = { ensure: Effect.succeed(""), models: Effect.succeed([model]), downloads: 0 };
  const start = (freeModels = false) =>
    makeAcpVmSignIn({
      instanceId,
      enabled: true,
      freeModels,
      models: Effect.suspend(() => script.models),
      onChanged: Effect.void,
      endAgents: Effect.void,
    }).pipe(
      Effect.provideService(AcpVmOpenCodeDrive, {
        isMade: Effect.succeed(true),
        ensure: Effect.suspend(() => {
          script.downloads += 1;
          return script.ensure;
        }),
      }),
    );
  type SignIn = Effect.Success<ReturnType<typeof start>>;
  const phase = (signIn: SignIn, wanted: ProviderAuthState["phase"]) =>
    signIn.auth.subscribe(OWNER).pipe(
      Stream.filter((state) => state.phase === wanted),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const stateWhen = (signIn: SignIn, until: (state: Effect.Success<SignIn["state"]>) => boolean) =>
    signIn.state.pipe(
      Effect.filterOrElse(until, () =>
        signIn.changes.pipe(Stream.filter(until), Stream.runHead, Effect.map(Option.getOrThrow)),
      ),
    );
  /** Up to where OpenCode's terminal waits for the user. */
  const begin = Effect.fnUntraced(function* (signIn: SignIn, methodId = "openai-key") {
    yield* signIn.auth.start(OWNER, Effect.void, methodId);
    const { flowId } = yield* phase(signIn, "waiting");
    return flowId ?? "";
  });
  /** As OpenCode does: saved first, then it ends. */
  const finish = (method: "key" | "oauth" = "key") => {
    disks.set(vmId, account(method));
    fake.ptys.findLast((pty) => pty.vmId === vmId)?.exit(0);
  };
  const madeSinceDeletion = Effect.map(fake.calls, (calls) => {
    const own = calls.filter((call) => call.vmId === vmId);
    return own
      .slice(own.findLastIndex(({ type }) => type === "delete") + 1)
      .filter(({ type }) => type === "ensure").length;
  });
  return {
    instanceId,
    runtime,
    script,
    start,
    phase,
    stateWhen,
    begin,
    finish,
    madeSinceDeletion,
    deleteDisk: Effect.suspend(() => {
      disks.delete(vmId);
      return runtime.deleteLoginVm(instanceId, Effect.void);
    }),
    file: path.join(baseDir, "vm", "sign-ins", `${instanceId}.json`),
  };
});
const settle = Effect.repeat(Effect.yieldNow, { times: 500 });

it.layer(layerTest)("AcpVmSignIn", (it) => {
  it.effect("finds a sign-in that was cancelled while it was checked", () =>
    Effect.gen(function* () {
      const { script, start, phase, stateWhen, begin, finish } = yield* makeInstance("cancelled");
      const signIn = yield* start();
      const flowId = yield* begin(signIn);
      const asked = yield* Deferred.make<void>();
      script.ensure = Effect.andThen(Deferred.succeed(asked, undefined), Effect.never);
      finish();
      yield* phase(signIn, "verifying");
      yield* Deferred.await(asked);
      script.ensure = Effect.succeed("");
      yield* signIn.auth.cancel(OWNER, flowId);
      const { signedIn } = yield* stateWhen(signIn, (state) => state.signedIn.length > 0);
      assert.deepEqual(signedIn, [{ id: "openai-key", name: "OpenAI API key" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("doesn't know of a sign-in that the server's end cut off, until it is refreshed", () =>
    Effect.gen(function* () {
      const { start, begin, finish } = yield* makeInstance("cut-off");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const signIn = yield* start();
          yield* begin(signIn, "chatgpt");
          // A look beside the terminal is from before what it will save.
          yield* signIn.refreshModels();
        }),
      );
      finish("oauth");
      const signIn = yield* start();
      const before = yield* signIn.state;
      assert.isFalse(before.checked);
      yield* signIn.refreshModels();
      const { checked, signedIn } = yield* signIn.state;
      assert.isTrue(checked);
      assert.deepEqual(signedIn, [{ id: "chatgpt", name: "ChatGPT" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("forgets a sign-in with its disk, also once there is another", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { instanceId, runtime, start, phase, begin, finish, deleteDisk, file } =
        yield* makeInstance("forgotten");
      const signIn = Effect.gen(function* () {
        const started = yield* start();
        yield* begin(started);
        finish();
        yield* phase(started, "succeeded");
        return started;
      });
      yield* Effect.scoped(signIn);
      yield* deleteDisk;
      yield* Effect.scoped(start());
      yield* runtime.loginVm(instanceId);
      const { signedIn, models } = yield* Effect.flatMap(start(), ({ state }) => state).pipe(
        Effect.scoped,
      );
      assert.deepEqual({ signedIn, models }, { signedIn: [], models: [] });

      const again = yield* signIn;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(again.removeWith(Effect.fail("unsaved")))));
      assert.isTrue(yield* fs.exists(file));
      yield* again.refreshModels();
      yield* again.removeWith(Effect.void);
      assert.isFalse(yield* fs.exists(file));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "looks for free models when they are switched on and after a sign-out, not as the server starts",
    () =>
      Effect.gen(function* () {
        const { script, start, stateWhen, deleteDisk } = yield* makeInstance("free");
        const unavailable = new VmLoginAgentUnavailableError({
          program: "OpenCode",
          version: "1",
          step: "download",
          cause: "offline",
        });
        script.ensure = Effect.fail(unavailable);
        for (const _start of [1, 2]) {
          yield* Effect.scoped(Effect.andThen(start(true), settle));
        }
        assert.equal(script.downloads, 1);

        script.ensure = Effect.succeed("");
        const signIn = yield* start(true);
        yield* signIn.auth.logout(Effect.void);
        const { models } = yield* stateWhen(signIn, (state) => state.models.length > 0);
        assert.deepEqual(models, [model]);

        yield* deleteDisk;
        yield* Effect.scoped(Effect.andThen(start(true), settle));
        assert.equal(script.downloads, 2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the default model when another account lists its own, as long as it is there",
    () =>
      Effect.gen(function* () {
        const { script, start, begin, finish, phase } = yield* makeInstance("default");
        const signIn = yield* start();
        const defaultAfter = Effect.fnUntraced(function* (...slugs: ReadonlyArray<string>) {
          // OpenCode's own choice is the first.
          script.models = Effect.succeed(
            slugs.map((slug, index) => ({
              ...model,
              slug,
              ...(index === 0 && { isDefault: true }),
            })),
          );
          yield* signIn.refreshModels();
          const { models } = yield* signIn.state;
          return models.flatMap(({ slug, isDefault }) => (isDefault === true ? [slug] : []));
        });
        yield* begin(signIn);
        finish();
        yield* phase(signIn, "succeeded");
        assert.deepEqual(yield* defaultAfter("plan/a", "plan/b"), ["plan/a"]);
        assert.deepEqual(yield* defaultAfter("paid/x", "plan/a"), ["plan/a"]);
        assert.deepEqual(yield* defaultAfter("paid/x", "plan/b"), ["paid/x"]);
      }).pipe(Effect.scoped),
  );

  it.effect("saves nothing and starts no VM for a look from before a sign-out", () =>
    Effect.gen(function* () {
      const { script, runtime, instanceId, start, phase, begin, finish, madeSinceDeletion } =
        yield* makeInstance("signed-out");
      const signIn = yield* start();
      yield* begin(signIn);
      finish();
      yield* phase(signIn, "succeeded");

      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<ReadonlyArray<ServerProviderModel>>();
      script.models = Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer));
      const looks = [
        yield* Effect.forkScoped(signIn.refreshModels()),
        yield* Effect.forkScoped(signIn.refreshModels()),
      ];
      yield* Deferred.await(asked);
      yield* begin(signIn);
      yield* signIn.auth.logout(Effect.void);
      yield* Deferred.succeed(answer, [model]);
      for (const look of looks) assert.isTrue(Exit.isFailure(yield* Fiber.await(look)));
      yield* settle;

      assert.deepEqual((yield* signIn.state).signedIn, []);
      assert.equal(yield* madeSinceDeletion, 0);
      assert.isFalse(yield* runtime.hasLoginVm(instanceId));
    }).pipe(Effect.scoped),
  );

  it.effect("starts no VM for a sign-in that a removal ends", () =>
    Effect.gen(function* () {
      const { runtime, instanceId, start, begin, madeSinceDeletion } =
        yield* makeInstance("removed");
      const signIn = yield* start();
      const flowId = yield* begin(signIn);
      yield* runtime.deleteLoginVm(instanceId, signIn.removeWith(Effect.void));
      yield* signIn.auth.cancel(OWNER, flowId);
      yield* settle;
      assert.equal(yield* madeSinceDeletion, 0);
    }).pipe(Effect.scoped),
  );
});
