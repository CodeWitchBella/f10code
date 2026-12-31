import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import { HostThreads, REVIEW_GUIDES_REFUSED } from "../hostThreads.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import type {
  ProviderTextGeneration,
  ThreadTitleGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const DEFAULT_SELECTION = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `The provider for generated text, '${instanceId}', isn't set up. Choose another text generation model in Settings, or write the text yourself.`,
            }),
          ),
    ),
  );

/**
 * What replaces the caller's input. `cwd` is set for everything but a review guide: the prompt
 * holds all the model needs, and an agent started in the project could load its config, which can
 * run commands on the host.
 */
interface RunOverrides {
  readonly modelSelection: ModelSelection;
  readonly cwd?: string;
}

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const hostThreads = yield* HostThreads;
  const fileSystem = yield* FileSystem.FileSystem;
  // One fixed folder: Claude Code keeps a ~/.claude/projects entry for every cwd it runs in.
  const emptyDirectory = (yield* Path.Path).join(
    (yield* ServerConfig.ServerConfig).providerStatusCacheDir,
    "text-generation",
  );
  // Only the thread's own instance, in its guest: no text generator, fallback or host run.
  const generateInVm = Effect.fn("TextGeneration.generateInVm")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    thread: Pick<OrchestrationV2AppThread, "id" | "vmId">,
    invoke: (
      service: ProviderTextGeneration,
      overrides: RunOverrides,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const instance = yield* registry.getInstance(selection.instanceId);
    if (instance?.vmTextGeneration === undefined) {
      return yield* new TextGenerationError({
        operation,
        detail: "This VM thread's provider can't generate text in its VM.",
      });
    }
    return yield* invoke(instance.vmTextGeneration(thread), { modelSelection: selection });
  });
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      overrides: RunOverrides,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    // The only text generation that hands the agent tools, and it runs them on the host.
    if (operation === "generateReviewGuide" && !hostThreads) {
      return yield* new TextGenerationError({ operation, detail: REVIEW_GUIDES_REFUSED });
    }
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* invoke(TextGenerationOperations.fromRunner("TextGenerator", textGenerator), {
        modelSelection: selection,
      });
    }
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const isDefault =
      selection.instanceId === DEFAULT_SELECTION.instanceId &&
      selection.model === DEFAULT_SELECTION.model;
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            // Codex is the default for users who only set up Claude, so there any failed check
            // counts. A diff doesn't go to another company than the one the user chose.
            (isDefault || !selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    if (selected?.status === "error" && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail: selected.message ?? "This provider's check failed. See Settings → Providers.",
      });
    }
    const overrides: RunOverrides =
      operation === "generateReviewGuide"
        ? { modelSelection: selection }
        : {
            modelSelection: selection,
            cwd: yield* fileSystem.makeDirectory(emptyDirectory, { recursive: true }).pipe(
              Effect.as(emptyDirectory),
              Effect.mapError(
                (cause) =>
                  new TextGenerationError({
                    operation,
                    detail: "Could not create the text generation folder.",
                    cause,
                  }),
              ),
            ),
          };
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, overrides)),
      ),
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, overrides) => service.generateCommitMessage({ ...input, ...overrides }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, overrides) => service.generatePrContent({ ...input, ...overrides }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* ({
      vmThread,
      ...input
    }) {
      if (vmThread !== undefined) {
        return yield* generateInVm(
          "generateBranchName",
          input.modelSelection,
          vmThread,
          (service) => service.generateBranchName(input),
        );
      }
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, overrides) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, ...overrides })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, overrides) => service.generateReviewGuide({ ...input, ...overrides }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, overrides) =>
          service.generateTranscriptionPostProcessing({ ...input, ...overrides }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function ({
      vmThread,
      ...input
    }) {
      const run = Effect.fn("TextGeneration.generateThreadTitle.run")(function* (
        textGeneration: ProviderTextGeneration,
        overrides: RunOverrides,
      ): Effect.fn.Return<ThreadTitleGenerationResult, TextGenerationError> {
        const linkedContext =
          input.linkedContext ??
          (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
            Effect.provideService(
              SourceControlProviderRegistry.SourceControlProviderRegistry,
              sourceControl,
            ),
          ));
        return yield* textGeneration.generateThreadTitle({
          ...input,
          linkedContext,
          ...overrides,
        });
      });
      return vmThread === undefined
        ? generate("generateThreadTitle", input.modelSelection, input.projectId, run)
        : generateInVm("generateThreadTitle", input.modelSelection, vmThread, run);
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
