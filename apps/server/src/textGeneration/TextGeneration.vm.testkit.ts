import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { HostThreads, REVIEW_GUIDES_REFUSED } from "../hostThreads.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";
import {
  layerEmptySourceControlRegistry,
  layerProviderInstanceRegistry,
  layerTextGenerationFolder,
  makeStaticSnapshot,
  makeTestOrchestrationAdapter,
} from "./TextGeneration.test.ts";
import * as TextGenerators from "./TextGenerators.ts";

/** A signed-in provider that notes the folder each kind of text was asked for in. */
const recordingInstance = (folders: Record<string, string>): ProviderInstance => {
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const record =
    <A>(operation: string, result: A) =>
    (input: { readonly cwd: string }) =>
      Effect.sync(() => {
        folders[operation] = input.cwd;
        return result;
      });
  return {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: instanceId },
    displayName: undefined,
    enabled: true,
    snapshot: makeStaticSnapshot({
      instanceId,
      driver,
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      version: null,
      checkedAt: "1970-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
    }),
    orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
    investigatesCheckout: true,
    textGeneration: TextGeneration.TextGeneration.of({
      generateCommitMessage: record("commit", { subject: "", body: "" }),
      generatePrContent: record("pr", { title: "", body: "" }),
      generateBranchName: record("branch", { branch: "" }),
      generateThreadTitle: record("title", { title: "" }),
      generateTranscriptionPostProcessing: record("voice", { transcription: "" }),
      generateReviewGuide: record("guide", { stops: [] }),
    }),
  };
};

const layerServices = (instance: ProviderInstance) =>
  Layer.mergeAll(
    layerProviderInstanceRegistry([instance]),
    TextGenerators.layer.pipe(
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected http request")),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    ),
    layerEmptySourceControlRegistry,
    ProviderInstallationGate.layer,
    layerTextGenerationFolder,
  ).pipe(Layer.provideMerge(ServerSettings.layerTest({})));

const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "chat-model",
};
const guideInput = {
  cwd: "/project",
  number: 1,
  title: "Change",
  description: "",
  baseBranch: "main",
  baseCommit: "abc",
  settledReview: "",
  modelSelection,
};

it.effect("refuses review guides on a server that runs threads only in VMs", () =>
  Effect.gen(function* () {
    const folders: Record<string, string> = {};
    // One would run an agent with tools outside a VM.
    const refused = yield* TextGeneration.make.pipe(
      Effect.provideService(HostThreads, false),
      Effect.flatMap((service) => service.generateReviewGuide(guideInput)),
      Effect.flip,
      Effect.provide(Layer.suspend(() => layerServices(recordingInstance(folders)))),
    );
    expect(refused.message).toContain(REVIEW_GUIDES_REFUSED);
    expect(folders).toEqual({});
  }),
);

it.effect("starts an agent in the project only for a review guide", () =>
  Effect.gen(function* () {
    const folders: Record<string, string> = {};
    yield* Effect.gen(function* () {
      const service = yield* TextGeneration.make;
      const cwd = "/project";
      yield* service.generateCommitMessage({
        cwd,
        branch: "topic",
        stagedSummary: "",
        stagedPatch: "",
        modelSelection,
      });
      yield* service.generatePrContent({
        cwd,
        baseBranch: "main",
        headBranch: "topic",
        commitSummary: "",
        diffSummary: "",
        diffPatch: "",
        modelSelection,
      });
      yield* service.generateBranchName({ cwd, message: "hello", modelSelection });
      yield* service.generateThreadTitle({
        cwd,
        message: "hello",
        linkedContext: "",
        modelSelection,
      });
      yield* service.generateTranscriptionPostProcessing({
        cwd,
        prompt: "hello",
        modelSelection,
      });
      yield* service.generateReviewGuide(guideInput);

      const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
      const empty = (yield* Path.Path).join(providerStatusCacheDir, "text-generation");
      expect(folders).toEqual({
        commit: empty,
        pr: empty,
        branch: empty,
        title: empty,
        voice: empty,
        guide: cwd,
      });
      expect(yield* (yield* FileSystem.FileSystem).readDirectory(empty)).toEqual([]);
    }).pipe(
      Effect.provideService(HostThreads, true),
      Effect.provide(Layer.suspend(() => layerServices(recordingInstance(folders)))),
    );
  }),
);
