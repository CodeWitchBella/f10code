/**
 * Uploads a VM thread's agent reads are copied into its guest, outside the clone, so the
 * prompt can name a guest path. Images and PDFs still travel inline as well.
 */
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { VmId } from "@t3tools/contracts/vm";
import { VM_GUEST_HOME, type VmHandle, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";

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

/** Copies a message's files into a guest, for an adapter that names them by their host paths. */
export const makeStageVmAttachments = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const runtime = yield* VmRuntime;
  return Effect.fn("VmAttachments.stageAll")(function* (
    vmId: VmId,
    attachments: ReadonlyArray<ChatAttachment>,
    /** Gets the copies, by the host path of each. */
    files: Map<string, string>,
  ) {
    if (attachments.length === 0) return;
    const guest = yield* runtime.ensure(vmId);
    for (const attachment of attachments) {
      const hostPath = resolveAttachmentPath({ attachmentsDir, attachment });
      if (hostPath === null) continue;
      const extractedHostPath = yield* DocumentText.resolveExtractedTextPath(hostPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      const staged = yield* stageVmAttachment({
        handle: guest,
        attachment,
        hostPath,
        extractedHostPath,
      });
      files.set(hostPath, staged.path);
      if (extractedHostPath !== undefined && staged.extracted !== undefined) {
        files.set(extractedHostPath, staged.extracted);
      }
    }
  });
});

/** `text` with the copies' paths in place of the host's. */
export const withGuestPaths = (text: string, files: ReadonlyMap<string, string>) =>
  // An office document's extracted text can have the path of the document in its own.
  [...files]
    .toSorted(([left], [right]) => right.length - left.length)
    .reduce((named, [host, guest]) => named.replaceAll(host, () => guest), text);
