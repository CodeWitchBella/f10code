import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import {
  resolveMediaSource,
  type ResolveMediaSourceInput,
} from "@t3tools/client-runtime/media-source";
import { normalizeNativeMarkdownUrl } from "./markdownLinks";
import { nativeDeviceLoopbackAddress } from "@t3tools/shared/hostClassification";

export interface MobileMarkdownMediaInput extends ResolveMediaSourceInput {
  /** Whether paths and localhost are the host's. A VM guest's get no asset URL and don't load. */
  readonly hostFiles: boolean;
}

export function resolveMobileMarkdownMediaSource(href: string, input: MobileMarkdownMediaInput) {
  const media = resolveMediaSource(href, input);
  if (
    !input.hostFiles &&
    (media?.access !== "direct" ||
      nativeDeviceLoopbackAddress(normalizeNativeMarkdownUrl(media.uri)) !== null)
  ) {
    return null;
  }
  if (media?.access !== "unavailable" || !input.workspaceRoot) return media;
  const source = classifyMarkdownImageSource(href, input.workspaceRoot);
  if (source._tag !== "WorkspaceFile") return media;
  return {
    ...media,
    access: "environment" as const,
    resource: {
      _tag: "draft-workspace-file" as const,
      cwd: input.workspaceRoot,
      path: source.path,
    },
  };
}

/** For a VM thread's text in a view without the thread's files. An empty `uri` keeps the placeholder. */
export const guestMarkdownImageSource = (image: { readonly href: string }) => {
  const media = resolveMobileMarkdownMediaSource(image.href, {
    threadId: undefined,
    hostFiles: false,
    imageEmbed: true,
  });
  return { uri: media?.access === "direct" ? normalizeNativeMarkdownUrl(media.uri) : "" };
};
