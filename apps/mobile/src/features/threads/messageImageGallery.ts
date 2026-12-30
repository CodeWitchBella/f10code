import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { imageMimeType } from "@t3tools/shared/image";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import { remoteAttachmentImageSource } from "../../lib/filePreviewGallery";
import { markdownImageSources } from "../../lib/markdownImageSources";
import { blockedMediaUrl } from "../../lib/markdownMediaSource";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";

export function messageImageGallery(
  message: { readonly text: string; readonly attachments?: readonly ChatAttachment[] },
  context: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    workspaceRoot: string | null | undefined;
    hostFiles: boolean;
    allowlist: ReadonlyArray<string> | undefined;
  },
): FilePreviewItem[] {
  const images: FilePreviewItem[] = [];
  for (const attachment of message.attachments ?? []) {
    if (attachment.type !== "image" && imageMimeType(attachment) === null) continue;
    images.push(remoteAttachmentImageSource(context.environmentId, attachment.id, attachment));
  }
  for (const href of markdownImageSources(message.text)) {
    // The viewer loads the images around the one it was opened for.
    if (blockedMediaUrl(href, context) !== null) continue;
    const preview = resolveMarkdownMediaPreview(href, { ...context, imageEmbed: true });
    if (preview?.kind === "image") images.push(preview.source);
  }
  return images;
}
