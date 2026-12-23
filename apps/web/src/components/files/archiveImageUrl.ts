import {
  type FilePreviewKind,
  hostPreviewMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";
import { isSvgAttachment } from "@t3tools/shared/image";
import { HTML_LINK_SCRIPT, htmlNoNetworkPolicy } from "@t3tools/shared/htmlRender";
import * as Base64 from "effect/encoding/Base64";

/**
 * A URL an `<img>` can show for an image taken out of an archive. SVG uses a data: URL, which
 * has an opaque origin wherever it is opened; other types use a blob: URL.
 */
export function archiveImageUrl(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
): { readonly url: string; readonly revoke: () => void } {
  const mimeType =
    hostPreviewMimeTypeFromExtension(path.slice(path.lastIndexOf("."))) ??
    "application/octet-stream";
  if (mimeType === "image/svg+xml") {
    return { url: `data:${mimeType};base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

/**
 * A URL for a local file, such as a draft attachment: SVG as a data: URL, like archive images, and
 * HTML with the policy the server sends with it once uploaded. `kind` is the one the preview shows
 * it as: a file's name and type can disagree.
 */
export async function localFileUrl(
  file: Blob,
  name: string,
  kind: FilePreviewKind,
): Promise<{ readonly url: string; readonly revoke: () => void }> {
  if (isSvgAttachment({ name, mimeType: file.type })) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { url: `data:image/svg+xml;base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const url = URL.createObjectURL(
    kind === "html"
      ? new Blob(
          [
            `<!doctype html><meta http-equiv="Content-Security-Policy" content="${htmlNoNetworkPolicy()}"><meta http-equiv="x-dns-prefetch-control" content="off">`,
            file,
            HTML_LINK_SCRIPT,
          ],
          { type: "text/html;charset=utf-8" },
        )
      : file,
  );
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
