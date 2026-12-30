/**
 * Uploads a VM thread's agent reads are copied into its guest, outside the clone, so the
 * prompt can name a guest path. Images and PDFs still travel inline as well.
 */
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { VM_GUEST_HOME, type VmHandle } from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";

/** Outside `/workspace`, so uploads never land in the project tree. */
export const VM_ATTACHMENTS_DIR = `${VM_GUEST_HOME}/.t3/attachments`;

export interface VmAttachmentPaths {
  readonly path: string;
  /** The extracted text of an office document, beside it. */
  readonly extracted: string | undefined;
}

// Names come from the uploader; a guest path keeps one plain segment of it.
const guestSegment = (name: string, fallback: string) => {
  const cleaned = name.replace(/[/\\\u0000-\u001f]/gu, "_").slice(0, 200);
  return cleaned === "" || cleaned === "." || cleaned === ".." ? fallback : cleaned;
};

/** Copies one attachment (and its extracted text) into the guest and returns the guest paths. */
export const stageVmAttachment = Effect.fn("VmAttachments.stage")(function* (input: {
  readonly handle: VmHandle;
  readonly attachment: ChatAttachment;
  readonly hostPath: string;
  readonly extractedHostPath: string | undefined;
}) {
  const directory = `${VM_ATTACHMENTS_DIR}/${guestSegment(input.attachment.id, "attachment")}`;
  const path = `${directory}/${guestSegment(input.attachment.name, "file")}`;
  yield* input.handle.copyIn({ guestPath: path, hostPath: input.hostPath });
  const extracted = input.extractedHostPath === undefined ? undefined : `${path}.txt`;
  if (extracted !== undefined && input.extractedHostPath !== undefined) {
    yield* input.handle.copyIn({ guestPath: extracted, hostPath: input.extractedHostPath });
  }
  return { path, extracted } satisfies VmAttachmentPaths;
});
