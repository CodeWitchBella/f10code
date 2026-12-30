import * as Schema from "effect/Schema";
import {
  audioMimeTypeFromExtension,
  isWorkspaceImagePreviewPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
export {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  mediaKindFromPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
import { GENERIC_MIME_TYPES } from "./image.ts";
import { createLegacyTextEncodingDetector } from "./legacyTextEncoding.ts";
export { createLegacyTextEncodingDetector, type LegacyTextEncoding } from "./legacyTextEncoding.ts";
import { parseUrl } from "./url.ts";
import { isAsxPlaylistName, isGoModuleFile, videoMimeType } from "./video.ts";

const EPUB_READER_FILES = new Set(["/epub-preview.html", "/epub-preview-sandbox.js"]);
const BRIDGE_GRANTED_READER = /^\/[\w-]{22}\/epub-preview\.html$/;
const BRIDGE_GRANTED_BOOK = /^\/[\w-]{22}\/api\/assets\//;

/**
 * Whether `path` is the EPUB reader page, its sandbox shim or a flat build asset (never a source
 * map): all an RTC route serves of the static web bundle, so mobile can open the reader there.
 */
export const isEpubReaderPath = (path: string): boolean =>
  EPUB_READER_FILES.has(path) || (/^\/assets\/\w[\w.-]*$/.test(path) && !path.endsWith(".map"));

export function epubPreviewRequest(url: URL): { src: string; name: string } | null {
  const params = new URLSearchParams(url.hash.slice(1));
  const file = params.get("file");
  const cut = params.get("name")?.slice(0, 300) ?? "";
  const last = cut.charCodeAt(cut.length - 1);
  const name = (last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut) || "EPUB";
  if (file?.startsWith("/api/assets/")) {
    const asset = parseUrl(file, url.origin);
    if (asset?.origin !== url.origin || !asset.pathname.startsWith("/api/assets/")) return null;
    return { src: asset.href, name };
  }
  // Mobile's loopback bridge serves the reader under one grant and the book under another.
  const book = file ? parseUrl(file) : null;
  if (!BRIDGE_GRANTED_READER.test(url.pathname) || book?.origin !== url.origin) return null;
  if (!BRIDGE_GRANTED_BOOK.test(book.pathname) || book.username || book.password) return null;
  return { src: book.href, name };
}

/** The reader's fragment for `file`, a same-origin path or a loopback grant's absolute URL. */
export function epubPreviewFragment(file: string, name: string) {
  return new URLSearchParams({ file, name }).toString();
}

export function epubPreviewUrl(uri: string, name: string) {
  const asset = parseUrl(uri);
  if (!asset || (asset.protocol !== "https:" && asset.protocol !== "http:")) return null;
  if (!asset.pathname.startsWith("/api/assets/") || asset.username || asset.password) return null;
  const fragment = epubPreviewFragment(asset.pathname + asset.search, name);
  return new URL(`/epub-preview.html#${fragment}`, asset.origin).href;
}

export type FilePreviewKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "html"
  | "markdown"
  | "mermaid"
  | "font"
  | "archive"
  | "sqlite"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "ipynb"
  | "text"
  | "unsupported";

export function filePreviewKind(
  file: { readonly name: string; readonly mimeType?: string },
  options?: { readonly richDocuments?: boolean },
): FilePreviewKind {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const name = file.name.toLowerCase();
  const extension = name.slice(name.lastIndexOf("."));
  const generic = !mime || GENERIC_MIME_TYPES.has(mime) || mime === "text/plain";
  const richDocuments = options?.richDocuments !== false;
  const office = officePreviewKind(file);
  if (office) {
    if (richDocuments) return office;
    return office === "ipynb" || mime.startsWith("text/") ? "text" : "unsupported";
  }
  const binary = binaryPreviewKind(file);
  if (binary) return binary;
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html") return "html";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
  // Linux's MIME database assigns .mdx to Sega 32X ROMs; text decoding still rejects binary bytes.
  if (extension === ".mdx" && mime === "application/x-genesis-32x-rom") return "markdown";
  if (richDocuments && mime === "text/vnd.mermaid") return "mermaid";
  // Chromium labels picked and dropped .woff files with the older application/font-woff type.
  if (mime.startsWith("font/") || mime === "application/font-woff")
    return richDocuments ? "font" : "unsupported";
  // Linux's MIME database also assigns .otf to OpenDocument formula templates.
  // FontFace validates the actual bytes before a specimen is shown.
  if (extension === ".otf" && mime === "application/vnd.oasis.opendocument.formula-template")
    return richDocuments ? "font" : "unsupported";
  if (mime.startsWith("image/")) return "image";
  // PLS and ASX playlists are text that no browser plays; Chromium still labels them audio/* or video/*.
  if (mime === "audio/x-scpls" || mime === "audio/x-ms-asx" || isAsxPlaylistName(name))
    return "text";
  if (isGoModuleFile(name, mime)) return "text";
  if (mime.startsWith("video/") && !generic) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (generic) {
    if (extension === ".pdf") return "pdf";
    if (/^\.html?$/.test(extension)) return "html";
    if (/^\.(md|markdown|mdown|mkd|mdx)$/.test(extension)) return "markdown";
    if (richDocuments && /^\.(mmd|mermaid)$/.test(extension)) return "mermaid";
    if (isWorkspaceFontPreviewPath(name)) return richDocuments ? "font" : "unsupported";
    const media = mediaMimeTypeFromExtension(extension);
    if (media?.startsWith("image/")) return "image";
    if (media?.startsWith("video/")) return "video";
    if (audioMimeTypeFromExtension(extension) !== null) return "audio";
  }
  // Unknown extensions and MIME types can still be source files. Verify the bytes on open.
  return "text";
}

const BINARY_MIME_TYPES = new Map([
  [".zip", "application/zip"],
  [".jar", "application/java-archive"],
  [".tar", "application/x-tar"],
  [".gz", "application/gzip"],
  [".tgz", "application/gzip"],
  [".dmg", "application/x-apple-diskimage"],
  [".sqlite", "application/vnd.sqlite3"],
  [".sqlite3", "application/vnd.sqlite3"],
  [".db", "application/vnd.sqlite3"],
]);

export function binaryPreviewKind(file: {
  readonly name: string;
  readonly mimeType?: string;
}): "archive" | "sqlite" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (["application/vnd.sqlite3", "application/x-sqlite3", "application/x-sqlite"].includes(mime))
    return "sqlite";
  if (
    [
      "application/zip",
      "application/x-zip-compressed",
      "application/java-archive",
      "application/x-java-archive",
      "application/x-tar",
      "application/gzip",
      "application/x-gzip",
      "application/x-compressed-tar",
      "application/x-apple-diskimage",
    ].includes(mime)
  )
    return "archive";
  if (mime && !GENERIC_MIME_TYPES.has(mime) && mime !== "text/plain") return null;
  const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const inferred = BINARY_MIME_TYPES.get(extension);
  return inferred === "application/vnd.sqlite3" ? "sqlite" : inferred ? "archive" : null;
}

export const FILE_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

const OFFICE_MIME_TYPES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf",
  epub: "application/epub+zip",
  ipynb: "application/x-ipynb+json",
} as const;

export type OfficePreviewKind = keyof typeof OFFICE_MIME_TYPES;

export function officePreviewKind(file: {
  readonly name: string;
  readonly mimeType?: string;
}): OfficePreviewKind | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime === "text/rtf") return "rtf";
  for (const kind of Object.keys(OFFICE_MIME_TYPES) as OfficePreviewKind[]) {
    if (mime === OFFICE_MIME_TYPES[kind]) return kind;
    if (
      (!mime ||
        GENERIC_MIME_TYPES.has(mime) ||
        mime === "text/plain" ||
        ((kind === "docx" || kind === "xlsx" || kind === "pptx") &&
          (mime === "application/x-ole-storage" || mime === "application/cdfv2")) ||
        (kind === "ipynb" && mime === "application/json")) &&
      file.name.toLowerCase().endsWith(`.${kind}`)
    )
      return kind;
  }
  return null;
}

export class FilePreviewDecodeError extends Schema.TaggedError<FilePreviewDecodeError>()(
  "FilePreviewDecodeError",
  { code: Schema.Literals(["text-binary", "text-not-utf8"]) },
) {}

export const isFilePreviewDecodeError = Schema.is(FilePreviewDecodeError);

export const FILE_TEXT_SAMPLE_BYTES = 512;

function isControlByte(byte: number) {
  return (byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13) || byte === 127;
}

export function filePreviewEncoding(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";

  const sample = bytes.subarray(0, FILE_TEXT_SAMPLE_BYTES);
  if (sample.includes(0)) {
    // Without a BOM, require at least two complete pairs with alternating NULs.
    const high = sample[0] === 0 ? 0 : 1;
    if (
      sample.length >= 4 &&
      sample.length % 2 === 0 &&
      sample.every((byte, i) => (i % 2 === high ? byte === 0 : !isControlByte(byte)))
    )
      return high === 0 ? "utf-16be" : "utf-16le";
    return "binary";
  }
  // Binary fields can be valid UTF-8. Allow ordinary whitespace and occasional controls in logs.
  let controls = 0;
  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i]!;
    // Terminal logs often color each word with an ANSI escape sequence.
    if (byte === 0x1b && (sample[i + 1] === 0x5b || sample[i + 1] === 0x5d)) continue;
    if (isControlByte(byte)) controls++;
  }
  return controls * 10 > sample.length ? "binary" : "utf-8";
}

function decodeBoundedText(bytes: Uint8Array, truncated: boolean) {
  const encoding = filePreviewEncoding(bytes);
  if (encoding === "binary") return null;
  // Streaming drops a partial character at the preview cap.
  const decode = (label: string) =>
    new TextDecoder(label, { fatal: true }).decode(bytes, { stream: truncated });
  try {
    return decode(encoding);
  } catch {
    if (encoding !== "utf-8") return null;
  }
  try {
    const detector = createLegacyTextEncodingDetector();
    detector.push(bytes);
    return decode(detector.encoding());
  } catch {
    throw new FilePreviewDecodeError({ code: "text-not-utf8" });
  }
}

export function decodeFilePreviewText(bytes: Uint8Array, truncated = false) {
  const bounded = bytes.subarray(0, FILE_TEXT_PREVIEW_MAX_BYTES);
  const isTruncated = truncated || bytes.length > bounded.length;
  const text = decodeBoundedText(bounded, isTruncated);
  if (text === null || text.includes("\0"))
    throw new FilePreviewDecodeError({ code: "text-binary" });
  return { text, truncated: isTruncated };
}

export const WORKSPACE_BROWSER_PREVIEW_EXTENSIONS = [".htm", ".html", ".pdf"] as const;

const BROWSER_MIME_TYPE_BY_EXTENSION = new Map([
  [".htm", "text/html"],
  [".html", "text/html"],
  [".pdf", "application/pdf"],
]);

const FONT_MIME_TYPE_BY_EXTENSION = new Map([
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

export function isWorkspaceFontPreviewPath(path: string): boolean {
  return /\.(ttf|otf|woff2?)$/i.test(path);
}

export function hostPreviewMimeTypeFromExtension(extension: string): string | null {
  if (!/^\.[a-z0-9-]+$/i.test(extension)) return null;
  return (
    mediaMimeTypeFromExtension(extension) ??
    audioMimeTypeFromExtension(extension) ??
    BROWSER_MIME_TYPE_BY_EXTENSION.get(extension.toLowerCase()) ??
    FONT_MIME_TYPE_BY_EXTENSION.get(extension.toLowerCase()) ??
    BINARY_MIME_TYPES.get(extension.toLowerCase()) ??
    (Object.hasOwn(OFFICE_MIME_TYPES, extension.toLowerCase().slice(1))
      ? OFFICE_MIME_TYPES[extension.toLowerCase().slice(1) as OfficePreviewKind]
      : null) ??
    null
  );
}

/**
 * The type a VM thread's file is served and shown as, or null when it stays text. The name alone
 * decides, never the guest. HTML, SVG and other XML can run or load things, so they stay text.
 */
export function vmFilePreviewMimeType(path: string): string | null {
  const extension = path.lastIndexOf(".");
  const mimeType = extension < 0 ? null : hostPreviewMimeTypeFromExtension(path.slice(extension));
  return mimeType !== null && /^(?:(?:image|video|audio)\/[\w.-]+|application\/pdf)$/.test(mimeType)
    ? mimeType
    : null;
}

function hasPreviewExtension(path: string, extensions: ReadonlyArray<string>): boolean {
  const literalPath = path.toLowerCase();
  return extensions.some((extension) => literalPath.endsWith(extension));
}

export function isWorkspaceBrowserPreviewPath(path: string): boolean {
  return hasPreviewExtension(path, WORKSPACE_BROWSER_PREVIEW_EXTENSIONS);
}

/** File viewers receive literal filesystem paths, not Markdown URLs. */
export function isWorkspaceVideoPreviewPath(path: string): boolean {
  return videoMimeType({ name: path, mimeType: "" }) !== null;
}

export function isWorkspacePreviewEntryPath(path: string): boolean {
  return (
    isWorkspaceBrowserPreviewPath(path) ||
    isWorkspaceImagePreviewPath(path) ||
    isWorkspaceFontPreviewPath(path) ||
    officePreviewKind({ name: path }) !== null ||
    binaryPreviewKind({ name: path }) !== null
  );
}
