import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ProviderUserInputAnswers,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { VmError } from "@t3tools/vm-firecracker/runtime";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as DocumentText from "./DocumentText.ts";
class UserInputAttachmentError extends Schema.TaggedError<UserInputAttachmentError>()(
  "UserInputAttachmentError",
  {
    operation: Schema.String,
    issue: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const quoteReference = Schema.encodeSync(Schema.fromJsonString(Schema.String));

/** Keep provider answer protocols unchanged; paths refer to files on the provider's server. */
export const appendUserInputAttachmentPaths = Effect.fn("appendUserInputAttachmentPaths")(
  function* (input: {
    answers: ProviderUserInputAnswers;
    attachmentsByQuestionId?: UserInputAttachments | undefined;
    attachmentsDir: string;
    /** Copies a file to where the agent reads it, such as a VM thread's guest, and names that. */
    stage?: (input: {
      readonly attachment: ChatAttachment;
      readonly hostPath: string;
      readonly extractedHostPath: string | undefined;
    }) => Effect.Effect<{ readonly path: string; readonly extracted: string | undefined }, VmError>;
  }) {
    const answers = new Map(Object.entries(input.answers));
    const fs = yield* FileSystem.FileSystem;
    const documents = yield* DocumentText.DocumentText;
    for (const [questionId, attachments] of Object.entries(input.attachmentsByQuestionId ?? {})) {
      if (attachments.length === 0) continue;
      const references: string[] = [];
      for (const attachment of attachments) {
        const path = resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment });
        if (
          !path ||
          !(yield* fs.exists(path).pipe(
            Effect.mapError(
              (cause) =>
                new UserInputAttachmentError({
                  operation: "respondToUserInput",
                  issue: `Could not access attachment '${attachment.name}'.`,
                  cause,
                }),
            ),
          ))
        ) {
          return yield* new UserInputAttachmentError({
            operation: "respondToUserInput",
            issue: `Attachment '${attachment.name}' is no longer available. Attach it again.`,
          });
        }
        const hostExtracted = yield* documents.ensure(path);
        const staged =
          input.stage === undefined
            ? { path, extracted: hostExtracted }
            : yield* input
                .stage({ attachment, hostPath: path, extractedHostPath: hostExtracted })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new UserInputAttachmentError({
                        operation: "respondToUserInput",
                        issue: `Could not copy attachment '${attachment.name}' to the agent.`,
                        cause,
                      }),
                  ),
                );
        const extracted = staged.extracted;
        references.push(
          `Attached ${attachment.type} ${quoteReference(attachment.name)}: ${quoteReference(staged.path)}${extracted ? ` (text extracted to: ${quoteReference(extracted)})` : ""}`,
        );
      }
      const answer = answers.get(questionId);
      const text = references.join("\n");
      answers.set(
        questionId,
        Array.isArray(answer)
          ? [...answer, text]
          : typeof answer === "string" && answer.length > 0
            ? `${answer}\n\n${text}`
            : text,
      );
    }
    return Object.fromEntries(answers);
  },
);
