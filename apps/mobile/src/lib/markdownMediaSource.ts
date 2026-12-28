import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import {
  resolveMediaSource,
  type ResolveMediaSourceInput,
} from "@t3tools/client-runtime/media-source";
import { normalizeNativeMarkdownUrl } from "./markdownLinks";
import { nativeDeviceLoopbackAddress } from "@t3tools/shared/hostClassification";
import { vmAllowsLoad } from "@t3tools/shared/pageNetwork";

/**
 * Whether the app may load `uri`, as a loader gets it, with nobody tapping it. For a VM thread's text
 * only from a host that its allowlist lets the VM itself connect to: the address could carry what
 * the agent read.
 */
export const mayLoadUnasked = (
  thread: {
    readonly hostFiles: boolean;
    readonly allowlist: ReadonlyArray<string> | undefined;
  },
  uri: string,
) => thread.hostFiles || vmAllowsLoad(thread.allowlist, normalizeNativeMarkdownUrl(uri));

/**
 * The address of an embed that a VM thread may not load, to show as a link in its place. Null for
 * all others, and for a guest's loopback address, which leads nowhere from here.
 */
export function blockedMediaUrl(
  href: string,
  thread: Parameters<typeof mayLoadUnasked>[0],
): string | null {
  if (thread.hostFiles) return null;
  const source = classifyMarkdownImageSource(href, null);
  if (source._tag !== "Direct") return null;
  const url = normalizeNativeMarkdownUrl(source.uri);
  return mayLoadUnasked(thread, url) || nativeDeviceLoopbackAddress(url) !== null ? null : url;
}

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

/**
 * For a VM thread's text in a view without the thread's files. An empty `uri` keeps the
 * placeholder; so does a failure, until the allowlist changes.
 */
export const guestMarkdownImageSource =
  (allowlist: ReadonlyArray<string> | undefined) => async (image: { readonly href: string }) => {
    const media = resolveMobileMarkdownMediaSource(image.href, {
      threadId: undefined,
      hostFiles: false,
      imageEmbed: true,
    });
    if (media?.access !== "direct") return { uri: "" };
    if (!mayLoadUnasked({ hostFiles: false, allowlist }, media.uri)) {
      throw new Error("The thread's allowlist leaves out this image's site");
    }
    return { uri: normalizeNativeMarkdownUrl(media.uri) };
  };
