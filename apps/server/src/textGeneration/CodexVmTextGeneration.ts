/**
 * Titles and branch names for a VM thread, made by its own Codex and login in its VM. The run gets a
 * CODEX_HOME of its own, so it neither reads the thread's config nor leaves anything in its history.
 */
import { TextGenerationError } from "@t3tools/contracts/git";
import { DEFAULT_TEXT_GENERATION_REASONING_EFFORT } from "@t3tools/contracts/model";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { threadVmId } from "@t3tools/contracts/vm";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { GUEST_CODEX_BINARY } from "@t3tools/vm-firecracker/codex";
import { VM_GUEST_HOME } from "@t3tools/vm-firecracker/runtime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import * as ServerConfig from "../config.ts";
import {
  guestAuthJson,
  guestCodexConfigArgs,
  guestCodexEnvironment,
  hostLogin,
} from "../orchestration-v2/Adapters/CodexVmLogin.ts";
import { decodeGuestText, runGuestCommand } from "../vm/guestCommand.ts";
import { stageVmAttachment } from "../vm/VmAttachments.ts";
import { VmThreadWorkspace } from "../vm/VmThreadWorkspace.ts";

const TIMEOUT = Duration.seconds(180);
const MAX_ANSWER_BYTES = 1024 * 1024;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const SCRIPT = `home=$(mktemp -d) || exit 1
trap 'rm -rf "$home"' EXIT
printf %s "$1" > "$home/auth.json"
printf %s "$2" > "$home/schema.json"
shift 2
cd "$home" && CODEX_HOME=$home "$@" --output-schema schema.json --output-last-message answer - >/dev/null || exit
cat answer`;

export const makeCodexVmTextGeneration = Effect.fn("makeCodexVmTextGeneration")(function* (
  credential: ProviderInstance["vmApiCredential"],
) {
  const workspace = yield* VmThreadWorkspace;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;

  return (thread: Pick<OrchestrationV2AppThread, "id" | "vmId">) =>
    TextGenerationOperations.fromRunner(
      "CodexVmTextGeneration",
      TextGenerationOperations.withoutInvestigation(
        "Codex in a VM thread",
        Effect.fn("CodexVmTextGeneration.run")(function* <S extends Schema.Top>(
          request: TextGenerationOperations.Request<S>,
        ): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
          const { operation, modelSelection, attachments = [] } = request;
          const failed = (cause: { readonly message: string }) =>
            new TextGenerationError({ operation, detail: cause.message, cause });
          const schemaJson = yield* encodeJson(toJsonSchemaObject(request.outputSchema)).pipe(
            Effect.mapError(failed),
          );
          const vmId = threadVmId(thread);
          const login = yield* hostLogin(credential).pipe(Effect.mapError(failed));
          const handle = yield* workspace.boot(vmId).pipe(Effect.mapError(failed));
          const images = yield* Effect.forEach(attachments, (attachment) => {
            const hostPath =
              attachment.type === "image"
                ? resolveAttachmentPath({ attachmentsDir, attachment })
                : null;
            return hostPath === null
              ? Effect.succeed([])
              : stageVmAttachment({
                  handle,
                  // Codex splits this option's value at each comma.
                  attachment: { ...attachment, name: "image" },
                  hostPath,
                  extractedHostPath: undefined,
                }).pipe(Effect.map(({ path }) => [path]));
          }).pipe(Effect.mapError(failed));
          const effort =
            getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
            DEFAULT_TEXT_GENERATION_REASONING_EFFORT;
          // ChatGPT subscription sharing rejects service tiers.
          const serviceTier =
            login === "openAiSharing" ? undefined : getCodexServiceTierOptionValue(modelSelection);
          const result = yield* runGuestCommand(handle, {
            command: [
              "/bin/sh",
              "-c",
              SCRIPT,
              "sh",
              guestAuthJson(login),
              schemaJson,
              GUEST_CODEX_BINARY,
              "exec",
              ...guestCodexConfigArgs(login),
              "--ephemeral",
              "--skip-git-repo-check",
              "--sandbox=read-only",
              `--model=${modelSelection.model}`,
              `--config=model_reasoning_effort="${effort}"`,
              ...(serviceTier ? [`--config=service_tier="${serviceTier}"`] : []),
              ...images.flat().map((image) => `--image=${image}`),
            ],
            cwd: VM_GUEST_HOME,
            env: guestCodexEnvironment(thread.id, vmId),
            stdin: request.prompt,
            maxOutputBytes: MAX_ANSWER_BYTES,
            timeout: TIMEOUT,
          }).pipe(
            Effect.mapError(failed),
            // The VM is up by now; the time is for the answer, as on the host.
            TextGenerationOperations.timeoutResponse(request),
          );
          if (Option.isNone(result)) {
            return yield* new TextGenerationError({
              operation,
              detail: "Codex CLI request timed out.",
            });
          }
          const { exitCode, stdout, stderr } = result.value;
          if (exitCode !== 0) {
            return yield* new TextGenerationError({
              operation,
              detail: `Codex CLI command failed: ${stderr.trim().slice(-2000) || `code ${exitCode}`}`,
            });
          }
          return yield* TextGenerationOperations.decodeJsonReply(
            request,
            "Codex",
            decodeGuestText(stdout),
          );
        }),
      ),
      { enforcesOutputSchema: true, timesResponse: true },
    );
});
