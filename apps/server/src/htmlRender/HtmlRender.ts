import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import {
  type CaptureInput,
  type ConsoleMessage,
  HtmlRenderBrowserError,
  type MeasureInput,
} from "@t3tools/shared/htmlPageDrawing";
import { isNetworkPath } from "@t3tools/shared/path";
import {
  clampHtmlRenderHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MEASURE_FONTS,
  HTML_RENDER_MEASURE_WIDTHS,
  htmlRenderTheme,
  htmlRenderThemeFragment,
  injectHtmlRenderBootstrap,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
} from "@t3tools/shared/themePalettes";
import type { VmPageProxy } from "@t3tools/vm-firecracker/proxy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { openMediaFile } from "../assets/MediaFile.ts";
import { askedHostsEnd } from "../assets/vmPageNetwork.ts";
import { extractedTextPath, resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  removeAttachmentFiles,
  createHtmlRenderAttachmentId,
  storedHtmlRenderIds,
} from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import { decodeHtmlAttribute } from "../project/ProjectFaviconResolver.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as HeadlessChrome from "./headlessChrome.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as VmNetworkProxy from "../vm/VmNetworkProxy.ts";
import * as VmWorkspaceFiles from "../vm/VmWorkspaceFiles.ts";

const MIB = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * MIB;
const MAX_PAGE_BYTES = 25 * MIB;
// What one VM thread may keep on the host, whose disk its guest must not fill.
const MAX_VM_THREAD_PAGES = 200;
const MAX_VM_THREAD_PAGE_BYTES = 250 * MIB;
const GUEST_IMAGES_TIMEOUT = "30 seconds";
const HTML_FILE_EXTENSION = /\.html?$/i;
// Like the image check, judge the bytes: a renamed .env or key does not start like a page.
const HTML_DOCUMENT_START = /^\s*<(?:!doctype\s+html|html)[\s>]/i;
// Round up, so a size just over a limit never reads as the limit itself.
const formatMib = (bytes: number) => `${(Math.ceil((bytes * 10) / MIB) / 10).toFixed(1)} MiB`;

export class HtmlRenderFileError extends Schema.TaggedError<HtmlRenderFileError>()(
  "HtmlRenderFileError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.path} is not a readable HTML document. Pass an absolute path to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`;
  }
}

export class HtmlRenderGuestFileError extends Schema.TaggedError<HtmlRenderGuestFileError>()(
  "HtmlRenderGuestFileError",
  {
    path: Schema.String,
    /** Says why, when the VM and not the file is the reason. */
    unavailable: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.unavailable !== undefined) return this.unavailable;
    return `${this.path} is not a readable HTML document in this thread's VM. Pass an absolute path under /workspace or /tmp to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`;
  }
}

export class HtmlRenderFileNotFoundError extends Schema.TaggedError<HtmlRenderFileNotFoundError>()(
  "HtmlRenderFileNotFoundError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.path} does not exist. Write the file first or fix the path, or pass html instead.`;
  }
}

export class HtmlRenderFileTooLargeError extends Schema.TaggedError<HtmlRenderFileTooLargeError>()(
  "HtmlRenderFileTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; a page must be at most ${formatMib(MAX_PAGE_BYTES)}.`;
  }
}

export class HtmlRenderImagesNotFoundError extends Schema.TaggedError<HtmlRenderImagesNotFoundError>()(
  "HtmlRenderImagesNotFoundError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `These local images could not be read: ${this.paths.join(", ")}. Use absolute paths to existing image files, or remove them.`;
  }
}

export class HtmlRenderGuestImagesTimeoutError extends Schema.TaggedError<HtmlRenderGuestImagesTimeoutError>()(
  "HtmlRenderGuestImagesTimeoutError",
  {},
) {
  override get message(): string {
    return `Reading the page's local images from the VM took longer than ${GUEST_IMAGES_TIMEOUT}. Use fewer or smaller images.`;
  }
}

export class HtmlRenderLocalImagesDeniedError extends Schema.TaggedError<HtmlRenderLocalImagesDeniedError>()(
  "HtmlRenderLocalImagesDeniedError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Embed these images as data: URIs instead of local paths: ${this.paths.join(", ")}. Only full-access threads may pass a local image path.`;
  }
}

export class HtmlRenderImageTooLargeError extends Schema.TaggedError<HtmlRenderImageTooLargeError>()(
  "HtmlRenderImageTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; each local image must be at most ${formatMib(MAX_IMAGE_BYTES)}.`;
  }
}

export class HtmlRenderPageTooLargeError extends Schema.TaggedError<HtmlRenderPageTooLargeError>()(
  "HtmlRenderPageTooLargeError",
  { sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `With its images inlined the page is ${formatMib(this.sizeBytes)}; the limit is ${formatMib(MAX_PAGE_BYTES)}. Use smaller images.`;
  }
}

export class HtmlRenderViewportHeightError extends Schema.TaggedError<HtmlRenderViewportHeightError>()(
  "HtmlRenderViewportHeightError",
  { found: Schema.String },
) {
  override get message(): string {
    return `The page uses a viewport height unit (${this.found}). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.`;
  }
}

// Check stylesheets, style attributes, and scripts (which may write either); skip comments whole.
// Consume unclosed comments, tags, or quotes through EOF to keep every pattern linear.
// A start tag's attributes, where a quoted value may hold `>`, as in `media="(width > 400px)"`.
const TAG_BODY = String.raw`(?:=[\t\n\f\r ]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*`;
const HTML_CSS_SOURCE = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])${TAG_BODY}(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<[a-z](${TAG_BODY})`,
  "gi",
);
// Inside a tag, skip other attributes' quoted values, such as a title that mentions style=.
// A quote opens a value only right after `=`; an unquoted value such as `it's` or `a="b` runs to a space.
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
// A script is not markup, so take any style block or attribute it spells out.
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
const VIEWPORT_HEIGHT_LENGTH = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])`;
// The lookbehind skips base64 runs, such as an inlined image that happens to contain "1vh",
// and identifiers such as `.h-100vmax` or `.h\+100vh`, while signed and scientific-notation lengths still count.
const VIEWPORT_HEIGHT_UNIT = new RegExp(String.raw`(?<![\w.+/\\-])${VIEWPORT_HEIGHT_LENGTH}`, "i");
// In CSS, skip comments, strings (ended by a newline, as CSS does) and unquoted url() bodies whole,
// so a length may follow `/`, as in `*/100vh` or `14px/3vh`. Escapes go first, running on
// through their identifier (`.h\/100vh`): after one, a quote or `/*` is plain text.
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S][\w-]*|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|((?<![\w.+\\-])${VIEWPORT_HEIGHT_LENGTH})`,
  "gi",
);

const findInCss = (css: string) => {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
};

// A style attribute is CSS once its character references are decoded.
const findInStyleAttributes = (tag: string) => {
  for (const [, ...values] of tag.matchAll(TAG_STYLE)) {
    for (const css of values) {
      const found = css === undefined ? undefined : findInCss(decodeHtmlAttribute(css, true));
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

// Scripts hold their own quotes, so what they write is not parsed as CSS strings.
const findInScript = (script: string) => {
  for (const [, ...captures] of script.matchAll(SCRIPT_STYLE)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const rejectViewportHeight = (html: string) => {
  for (const [, scriptTag, script, sheet, tag] of html.matchAll(HTML_CSS_SOURCE)) {
    const found =
      script !== undefined
        ? (findInStyleAttributes(scriptTag ?? "") ?? findInScript(script))
        : tag !== undefined
          ? findInStyleAttributes(tag)
          : findInCss(sheet ?? "");
    if (found !== undefined) return Effect.fail(new HtmlRenderViewportHeightError({ found }));
  }
  return Effect.void;
};

export class HtmlRenderStoreFullError extends Schema.TaggedError<HtmlRenderStoreFullError>()(
  "HtmlRenderStoreFullError",
  { pages: Schema.Number, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `This thread already stores ${this.pages} HTML pages (${formatMib(this.sizeBytes)}); a VM thread may store ${MAX_VM_THREAD_PAGES} pages and ${formatMib(MAX_VM_THREAD_PAGE_BYTES)}, and stored pages are deleted only with the thread. Answer without html_render, or ask the user to continue in a new thread.`;
  }
}

/** Unlike a host thread's page, a VM thread's is never drawn without Chrome's sandbox. */
export class HtmlRenderSandboxRequiredError extends Schema.TaggedError<HtmlRenderSandboxRequiredError>()(
  "HtmlRenderSandboxRequiredError",
  {},
) {
  override get message(): string {
    return "The T3 server runs as root, where Chrome's sandbox cannot start, and a VM thread's page is never drawn without it. Run the server as a nonroot user. `T3CODE_SERVER_BROWSER_SANDBOX=0` does not apply to VM threads. html_render still works.";
  }
}

export class HtmlRenderStoreError extends Schema.TaggedError<HtmlRenderStoreError>()(
  "HtmlRenderStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The HTML render could not be saved.";
  }
}

/**
 * For the page's author. Asking the user to add such a host would change nothing: the allowlist
 * covers it.
 * Not in the page's own console, since the desktop app's drawing can't tell these apart.
 */
const downloadOnlyNote = (hosts: ReadonlySet<string>) =>
  `Pages load nothing from download-only hosts, so these were blocked: ${[...hosts].join(", ")}. This VM thread's network allowlist already covers them, so don't ask the user to add them. Inline what they provide.`;

export type HtmlRenderPrepareError =
  | HtmlRenderGuestImagesTimeoutError
  | HtmlRenderImagesNotFoundError
  | HtmlRenderLocalImagesDeniedError
  | HtmlRenderImageTooLargeError
  | HtmlRenderPageTooLargeError
  | HtmlRenderViewportHeightError;

export type HtmlRenderSource = { readonly html: string } | { readonly path: string };

type HtmlRenderFileErrors =
  | HtmlRenderFileError
  | HtmlRenderGuestFileError
  | HtmlRenderFileNotFoundError
  | HtmlRenderFileTooLargeError;

interface HtmlRenderCaller {
  /** Whether the caller may have local image files read for it. */
  readonly localImages: boolean;
  /**
   * A VM thread's page: its files are read in the guest, never here, it reaches the thread's
   * network allowlist, and the browser that draws it always has its sandbox.
   */
  readonly vm: boolean;
}

export interface HtmlPreview {
  readonly png: string;
  readonly width: number;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: ReadonlyArray<ConsoleMessage>;
  readonly missingImages?: ReadonlyArray<string>;
}

export class HtmlRender extends Context.Service<
  HtmlRender,
  {
    /** `localImages`: whether the caller may have local image files read for it. */
    readonly prepare: (
      html: string,
      localImages: boolean,
    ) => Effect.Effect<string, HtmlRenderPrepareError>;
    readonly publish: (
      input: HtmlRenderSource &
        HtmlRenderCaller & {
          readonly threadId: ThreadId;
          readonly title: string;
          readonly height: number;
        },
    ) => Effect.Effect<
      /** `note`: for the page's author, when it asked for download-only hosts. */
      HtmlRenderReference & { readonly note?: string },
      | HtmlRenderFileErrors
      | HtmlRenderPrepareError
      | HtmlRenderStoreError
      | HtmlRenderStoreFullError
    >;
    readonly preview: (
      input: HtmlRenderSource &
        HtmlRenderCaller & {
          readonly threadId?: ThreadId | undefined;
          readonly width?: number | undefined;
          readonly appearance?: ThemeAppearance | undefined;
        },
    ) => Effect.Effect<
      HtmlPreview,
      | HtmlRenderFileErrors
      | HtmlRenderSandboxRequiredError
      | Exclude<HtmlRenderPrepareError, HtmlRenderImagesNotFoundError>
      | PreviewBrowser.PreviewBrowserInstallError
      | PreviewBrowser.PreviewBrowserInstallingError
      | PreviewBrowser.PreviewBrowserUnsupportedError
      | PreviewBrowserHost.PreviewBrowserHostError
      | HtmlRenderBrowserError
    >;
  }
>()("t3/htmlRender/HtmlRender") {}

const IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};
const IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_TYPES).join("|");
const ABSOLUTE_PATH = String.raw`(?:file:\/\/(?=\/(?![\\/]))|file:\/\/\/(?=[a-z]:[\\/]))?(?:/(?![\\/])|[a-z]:[\\/])`;
const MAX_IMAGE_REFERENCE_LENGTH = 2_048;
// One quoted string or `url()` that holds an absolute path, up to its end. What the path names is
// checked in `imagePathLength`: with that in the pattern, a hostile page backtracks for minutes.
// A string ends at the next quote like its own, so each stretch of a page is read a few times at most.
const LOCAL_PATH_TOKEN = new RegExp(
  String.raw`"(?=${ABSOLUTE_PATH})([^"\r\n]*)"|'(?=${ABSOLUTE_PATH})([^'\r\n]*)'|\x60(?=${ABSOLUTE_PATH})([^\x60\r\n]*)\x60` +
    String.raw`|url\(\s*(?=${ABSOLUTE_PATH})([^\r\n"'\x60()]*)(?:[\r\n]\s*)?\)`,
  "gi",
);
const IMAGE_PATH_END = new RegExp(String.raw`\.(?:${IMAGE_EXTENSIONS})$`, "i");
const SVG_FRAGMENT = /\.svg#/gi;

/** How much of a token's text is an image's path, without an SVG's `#fragment`; 0 for none. */
const imagePathLength = (text: string, inUrl: boolean) => {
  if (text.length > 2 * MAX_IMAGE_REFERENCE_LENGTH) return 0;
  // Unlike a string's, a fragment in `url()` has no spaces.
  const fragmentFrom = Math.max(
    text.length - MAX_IMAGE_REFERENCE_LENGTH,
    inUrl ? (/^[\s\S]*\s/.exec(text)?.[0].length ?? 0) : 0,
  );
  for (const { index } of text.matchAll(SVG_FRAGMENT)) {
    const end = index + ".svg".length;
    if (end >= fragmentFrom && end <= MAX_IMAGE_REFERENCE_LENGTH) return end;
  }
  return text.length <= MAX_IMAGE_REFERENCE_LENGTH && IMAGE_PATH_END.test(text) ? text.length : 0;
};

const localImageSpans = function* (html: string) {
  LOCAL_PATH_TOKEN.lastIndex = 0;
  for (
    let match = LOCAL_PATH_TOKEN.exec(html);
    match !== null;
    match = LOCAL_PATH_TOKEN.exec(html)
  ) {
    const [token, double, single, backtick, url] = match;
    const next = LOCAL_PATH_TOKEN.lastIndex;
    const text = url?.trimEnd() ?? double ?? single ?? backtick ?? "";
    const length = imagePathLength(text, url !== undefined);
    if (length === 0) {
      // Text that is no image may hold one, or end with the quote that starts one.
      LOCAL_PATH_TOKEN.lastIndex = match.index + 1;
      continue;
    }
    const start =
      match.index + (url === undefined ? 1 : "url(".length + token.slice(4).search(/\S/));
    yield [start, start + length] as const;
    LOCAL_PATH_TOKEN.lastIndex = next;
  }
};
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
// The lookahead-and-backreference makes the tag name atomic, so an unterminated tag cannot backtrack quadratically.
const HTML_TOKEN = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(\/?)(?=([a-z][^\s"'<>/=]*))\2${HTML_TAG_END}|<[!/?]${HTML_TAG_END}`,
  "gi",
);
const HTML_TAG_ATTR = /([^\s"'<>/=]+)(?:\s*=\s*("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*))?/g;
const PLAIN_TEXT_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description)$/i;
const CODE_ELEMENT = /^(?:script|style)$/;
const TEXT_ELEMENT = /^(?:textarea|title|xmp|iframe|noembed|noframes|noscript)$/;
const FOREIGN_ELEMENT = /^(?:svg|math)$/;
// Elements inside SVG/MathML whose children browsers parse as HTML again.
const HTML_INTEGRATION_POINT = /^(?:svg (?:foreignobject|desc)|math (?:mi|mo|mn|ms|mtext))$/;
const blank = (source: string) => source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length));
const blankPlainTextAttrs = (tag: string) =>
  tag.replace(HTML_TAG_ATTR, (attr, name: string, value: string | undefined) =>
    value && PLAIN_TEXT_ATTR.test(name) ? attr.slice(0, -value.length) + blank(value) : attr,
  );

// Text content, comments and text attributes like `title` are visible text, never image references.
const findLocalImages = (html: string) => {
  const images: Array<{ readonly start: number; readonly end: number; readonly path: string }> = [];
  const scan = (offset: number, source: string, inTag: boolean) => {
    for (const span of localImageSpans(source)) {
      const start = offset + span[0];
      const end = offset + span[1];
      const rawPath = html.slice(start, end);
      const path = inTag ? decodeHtmlAttribute(rawPath, true) : rawPath;
      if (path === rawPath || !isNetworkPath(path)) images.push({ start, end, path });
    }
  };
  // Inside SVG/MathML `<x/>` closes itself and `</svg>` ends an unclosed `title`. Script and style
  // still end only at their own close tag, since SVG script bodies may quote markup in CDATA.
  // One entry per open `<svg>`/`<math>`, with the HTML integration point open in it, if any.
  const foreignRoots: Array<{ readonly root: string; htmlIn?: string | undefined }> = [];
  const tokens = new RegExp(HTML_TOKEN);
  for (let token = tokens.exec(html); token; token = tokens.exec(html)) {
    const [source, closing, rawName] = token;
    const name = rawName?.toLowerCase();
    if (!name) continue;
    const current = foreignRoots.at(-1);
    if (closing) {
      if (FOREIGN_ELEMENT.test(name)) foreignRoots.pop();
      else if (current?.htmlIn === name) current.htmlIn = undefined;
      continue;
    }
    scan(token.index, blankPlainTextAttrs(source), true);
    // Unquoted values keep a trailing `/` (`data-base=/assets/>`), so drop attributes first.
    const selfClosing = source.replace(HTML_TAG_ATTR, "").endsWith("/>");
    const foreign = current !== undefined && current.htmlIn === undefined;
    if (FOREIGN_ELEMENT.test(name)) {
      // An `<svg>` directly inside `<math>` stays MathML, and the reverse.
      if (!selfClosing) foreignRoots.push({ root: foreign ? current.root : name });
      continue;
    }
    if (foreign && !selfClosing && HTML_INTEGRATION_POINT.test(`${current.root} ${name}`)) {
      current.htmlIn = name;
      continue;
    }
    if (!foreign && name === "plaintext") break;
    const code = CODE_ELEMENT.test(name);
    if ((!code && !TEXT_ELEMENT.test(name)) || (foreign && selfClosing)) continue;
    const bodyStart = token.index + source.length;
    const close = new RegExp(
      String.raw`</(${name}${foreign && !code ? "|svg|math" : ""})(?=[\s/>])${HTML_TAG_END}`,
      "gi",
    );
    close.lastIndex = bodyStart;
    const end = close.exec(html);
    const bodyEnd = end?.index ?? html.length;
    if (code) scan(bodyStart, html.slice(bodyStart, bodyEnd), false);
    tokens.lastIndex = end?.[1]!.toLowerCase() === name ? bodyEnd + end[0].length : bodyEnd;
  }
  return images;
};

// Inside a JS string literal a Windows path's backslashes are escaped.
const filePathFor = (reference: string) => {
  const local = /^file:\/\/\/[a-z]:[\\/]/i.test(reference)
    ? reference.slice("file:///".length)
    : /^file:\/\/\/(?![\\/])/i.test(reference)
      ? reference.slice("file://".length)
      : reference;
  return /^[a-z]:/i.test(local) ? local.replaceAll("\\\\", "\\") : local;
};

// A file: URL means its decoded path; a raw path tries itself before its decoded form.
const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  if (/^file:/i.test(literal)) return [];
  const decoded = safeDecodeURIComponent(literal);
  const candidates = /^file:/i.test(reference) ? [decoded, literal] : [literal, decoded];
  return [...new Set(candidates)].filter(
    (candidate) => !candidate.includes("\0") && !isNetworkPath(candidate),
  );
};

const dataUriPrefix = (path: string) =>
  `data:${IMAGE_MIME_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream"};base64,`;

const latin1 = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

// Validate bytes, not filenames, so renamed files or symlinks cannot inline secrets.
const isImageBytes = (bytes: Uint8Array) => {
  const head = latin1(bytes, 0, 12);
  if (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") ||
    (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))
  ) {
    return true;
  }
  return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)));
};

const after = (text: string, token: string, from: number) => {
  const at = text.indexOf(token, from);
  return at === -1 ? -1 : at + token.length;
};

const hasSvgRoot = (text: string) => {
  let at = 0;
  while (at !== -1) {
    while (/\s/.test(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (text.slice(at, at + 9).toLowerCase() === "<!doctype") at = afterDoctype(text, at + 9);
    // XML names are case-sensitive, and only these characters can end one here.
    else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
  }
  return false;
};

const afterDoctype = (text: string, from: number) => {
  let inSubset = false;
  let at = from;
  while (at !== -1 && at < text.length) {
    const char = text[at];
    if (char === '"' || char === "'") at = after(text, char, at + 1);
    else if (inSubset && text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (inSubset && text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (char === ">" && !inSubset) return at + 1;
    else {
      if (char === "[") inSubset = true;
      else if (char === "]") inSubset = false;
      at += 1;
    }
  }
  return -1;
};

/** Reads local images for a page, from the host or from a thread's guest. */
interface ImageFiles {
  /** None unless `path` is a regular file. */
  readonly size: (path: string) => Effect.Effect<Option.Option<number>>;
  /** At most `maxBytes`. */
  readonly read: (path: string, maxBytes: number) => Effect.Effect<Option.Option<Uint8Array>>;
}

const hostImages = (fileSystem: FileSystem.FileSystem): ImageFiles => ({
  size: (path) =>
    fileSystem
      .stat(path)
      .pipe(
        Effect.option,
        Effect.map(Option.filter((info) => info.type === "File")),
        Effect.map(Option.map((info) => Number(info.size))),
      ),
  read: (path, maxBytes) =>
    fileSystem.stream(path, { bytesToRead: maxBytes }).pipe(Stream.mkUint8Array, Effect.option),
});

/** `images`: where to read local images, undefined for a caller who may not have them read. */
const inlineLocalImages = Effect.fn("HtmlRender.inlineLocalImages")(function* (
  html: string,
  images: ImageFiles | undefined,
) {
  const references = findLocalImages(html);
  if (references.length === 0) return { html, missing: [] };
  // Decided on the exact references read below, before any file is touched.
  if (images === undefined) {
    return yield* new HtmlRenderLocalImagesDeniedError({
      paths: [...new Set(references.map((reference) => reference.path))],
    });
  }
  const files = yield* Effect.forEach(
    [...new Set(references.map((reference) => reference.path))],
    (path) =>
      Effect.gen(function* () {
        for (const candidate of filePathCandidatesFor(path)) {
          const size = yield* images.size(candidate);
          if (Option.isSome(size)) return { path, filePath: candidate, size: size.value };
        }
        return { path, filePath: undefined, size: undefined };
      }),
    { concurrency: 8 },
  );
  const oversized = files.find((file) => file.size !== undefined && file.size > MAX_IMAGE_BYTES);
  if (oversized?.size !== undefined) {
    return yield* new HtmlRenderImageTooLargeError({
      path: oversized.path,
      sizeBytes: oversized.size,
    });
  }
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const pageBytes = references.reduce((total, reference) => {
    const size = sizes.get(reference.path);
    return size === undefined
      ? total
      : total +
          dataUriPrefix(reference.path).length +
          Math.ceil(size / 3) * 4 -
          Buffer.byteLength(html.slice(reference.start, reference.end));
  }, Buffer.byteLength(html));
  if (pageBytes > MAX_PAGE_BYTES) {
    return yield* new HtmlRenderPageTooLargeError({ sizeBytes: pageBytes });
  }
  // Files can grow after stat; bound each read and stop when accumulated images cannot fit.
  let readBytes = 0;
  const inlinable = yield* Effect.forEach(
    files.filter((file) => file.size !== undefined),
    (file) =>
      Effect.gen(function* () {
        if (file.filePath === undefined) return [];
        const read = yield* images.read(file.filePath, MAX_IMAGE_BYTES + 1);
        if (Option.isNone(read) || !isImageBytes(read.value)) return [];
        const bytes = read.value;
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
          return yield* new HtmlRenderImageTooLargeError({
            path: file.path,
            sizeBytes: bytes.byteLength,
          });
        }
        readBytes += Math.ceil(bytes.byteLength / 3) * 4;
        if (readBytes > MAX_PAGE_BYTES) {
          return yield* new HtmlRenderPageTooLargeError({ sizeBytes: readBytes });
        }
        return [{ path: file.path, bytes }];
      }),
    { concurrency: 4 },
  ).pipe(Effect.map((entries) => entries.flat()));
  const dataUris = new Map(
    inlinable.map(
      (image) =>
        [
          image.path,
          dataUriPrefix(image.path) + Buffer.from(image.bytes).toString("base64"),
        ] as const,
    ),
  );
  // The sizes above are what the guest or the disk said; these are what the page would hold, once
  // for each reference.
  const inlinedBytes = references.reduce((total, { path, start, end }) => {
    const dataUri = dataUris.get(path);
    return dataUri === undefined
      ? total
      : total + dataUri.length - Buffer.byteLength(html.slice(start, end));
  }, Buffer.byteLength(html));
  if (inlinedBytes > MAX_PAGE_BYTES) {
    return yield* new HtmlRenderPageTooLargeError({ sizeBytes: inlinedBytes });
  }
  const parts: Array<string> = [];
  let cursor = 0;
  for (const reference of references) {
    const dataUri = dataUris.get(reference.path);
    if (dataUri === undefined) continue;
    parts.push(html.slice(cursor, reference.start), dataUri);
    cursor = reference.end;
  }
  parts.push(html.slice(cursor));
  return {
    html: parts.join(""),
    missing: files.filter((file) => !dataUris.has(file.path)).map((file) => file.path),
  };
});

const MIN_PREVIEW_WIDTH = 240;
const MAX_PREVIEW_WIDTH = 1_600;
const MAX_CONCURRENT_BROWSERS = 2;
const MEASURE_TIMEOUT = "6 seconds";
// Far more than a 25 MiB page needs, and it ends one that fills the host's memory.
const VM_PAGE_MEMORY_BYTES = 2 * 1024 * MIB;

// Measure the desktop width last so a slow text read cannot delay another page load.
const MEASURE_WIDTHS = [
  ...HTML_RENDER_MEASURE_WIDTHS.filter((width) => width !== HTML_RENDER_COLUMN_WIDTH),
  HTML_RENDER_COLUMN_WIDTH,
];

const MEASURE_FRAGMENT = htmlRenderThemeFragment(
  htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_MEASURE_FONTS),
);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const threadViewers = yield* ThreadViewers.ThreadViewers;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const vmFiles = yield* VmWorkspaceFiles.VmWorkspaceFiles;
  const vmNetwork = yield* Effect.serviceOption(VmNetworkProxy.VmNetworkProxy);
  // One page at a time per VM thread: a hostile guest could otherwise have many large pages in
  // memory at once, take every browser, or store pages past its limit.
  const vmThreads = yield* KeyedLock.make<ThreadId>();
  const browsers = yield* Semaphore.make(MAX_CONCURRENT_BROWSERS);
  // VM threads share one of them, so hostile guests can't keep other threads from drawing.
  const vmBrowsers = yield* Semaphore.make(1);
  const withBrowser =
    (vmThreadId: ThreadId | undefined) =>
    <A, E, R>(draw: Effect.Effect<A, E, R>) =>
      vmThreadId === undefined
        ? browsers.withPermits(1)(draw)
        : vmBrowsers.withPermits(1)(browsers.withPermits(1)(draw));
  const agentScope = yield* AgentScope;
  // Keep Chrome sandboxed unless explicitly disabled; root must opt out to run.
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  const { command: setupCommand } = yield* resolveHostCliCommand(
    PreviewBrowserHost.SETUP_SUBCOMMAND,
    ["--base-dir", config.baseDir],
  );

  // No network when anything about the thread's allowlist fails.
  const pageProxy = (vmThreadId: ThreadId) =>
    Option.isNone(vmNetwork)
      ? Effect.undefined
      : vmNetwork.value.servePage(vmThreadId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.catch((cause) =>
            Effect.logWarning("Drawing a VM thread's page without network.", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );

  const launching = <A>(
    executable: string,
    vmThreadId: ThreadId | undefined,
    run: (browser: {
      readonly noSandbox: boolean;
      readonly proxy: VmPageProxy | undefined;
      readonly limit?: HeadlessChrome.BrowserLimit | undefined;
    }) => Effect.Effect<A, HtmlRenderBrowserError>,
  ) =>
    withBrowser(vmThreadId)(
      (vmThreadId === undefined
        ? run({ noSandbox, proxy: undefined })
        : pageProxy(vmThreadId).pipe(
            Effect.flatMap((proxy) =>
              run({
                noSandbox: false,
                proxy,
                limit: { agentScope, memoryMaxBytes: VM_PAGE_MEMORY_BYTES },
              }),
            ),
            Effect.scoped,
          )
      ).pipe(
        Effect.catchTags({
          HtmlRenderBrowserError: (error) =>
            error.output === undefined
              ? Effect.fail(error)
              : PreviewBrowserHost.diagnoseLaunchFailure({
                  executable,
                  setupCommand,
                  output: error.output,
                }).pipe(
                  Effect.provideContext(services),
                  Effect.flatMap((hostError) =>
                    Effect.fail(
                      vmThreadId !== undefined && hostError?._tag === "PreviewBrowserRootError"
                        ? new HtmlRenderSandboxRequiredError()
                        : (hostError ?? error),
                    ),
                  ),
                ),
        }),
      ),
    );

  // In the Flatpak headless Chrome has no sandbox, so there the desktop app draws pages or nobody does.
  const inFlatpak = yield* HostProcess.InFlatpak;
  const desktopChannel = yield* Effect.serviceOption(DesktopBrowserChannel.DesktopBrowserChannel);
  const onDesktop = Effect.fn("HtmlRender.onDesktop")(
    function* <A>(
      vmThreadId: ThreadId | undefined,
      run: (
        desktop: DesktopBrowserChannel.DesktopBrowserChannel["Service"],
        page: Pick<
          Parameters<DesktopBrowserChannel.DesktopBrowserChannel["Service"]["drawPage"]>[0],
          "threadId" | "network"
        >,
        proxy: VmPageProxy | undefined,
      ) => Effect.Effect<A, DesktopBrowserChannel.DesktopPageError>,
    ) {
      if (Option.isNone(desktopChannel)) {
        return yield* new HtmlRenderBrowserError({ reason: "no desktop app is attached" });
      }
      const proxy = vmThreadId === undefined ? undefined : yield* pageProxy(vmThreadId);
      return yield* run(
        desktopChannel.value,
        {
          threadId: vmThreadId ?? "host",
          ...(proxy === undefined
            ? {}
            : { network: { port: proxy.port, allowlist: proxy.allowlist } }),
        },
        proxy,
      ).pipe(Effect.mapError(({ reason }) => new HtmlRenderBrowserError({ reason })));
    },
    Effect.scoped,
    (draw, vmThreadId) => withBrowser(vmThreadId)(draw),
  );

  const measureHeadless = Effect.fnUntraced(function* (
    page: MeasureInput,
    vmThreadId: ThreadId | undefined,
    onProxy: (proxy: VmPageProxy | undefined) => void,
  ) {
    const executable = yield* previewBrowser.installed;
    if (Option.isNone(executable)) return undefined;
    return yield* launching(executable.value, vmThreadId, (browser) => {
      onProxy(browser.proxy);
      return HeadlessChrome.measureHtmlRender({
        ...browser,
        ...page,
        executable: executable.value,
      }).pipe(Effect.provideContext(services));
    });
  });

  const captureHeadless = Effect.fnUntraced(function* (
    page: CaptureInput,
    vmThreadId: ThreadId | undefined,
    onProxy: (proxy: VmPageProxy | undefined) => void,
  ) {
    const executable = yield* previewBrowser.executable;
    return yield* launching(executable, vmThreadId, (browser) => {
      onProxy(browser.proxy);
      return HeadlessChrome.captureHtmlScreenshot({ ...page, ...browser, executable }).pipe(
        Effect.provideContext(services),
      );
    });
  });

  const measure = Effect.fn("HtmlRender.measure")(
    function* (
      html: string,
      vmThreadId: ThreadId | undefined,
      onProxy: (proxy: VmPageProxy | undefined) => void,
    ) {
      const page = {
        html,
        widths: MEASURE_WIDTHS,
        urlFragment: MEASURE_FRAGMENT,
      };
      const measuring = inFlatpak
        ? onDesktop(vmThreadId, (desktop, thread, proxy) => {
            onProxy(proxy);
            return desktop.measurePage({ ...page, ...thread });
          })
        : measureHeadless(page, vmThreadId, onProxy);
      const measured = yield* measuring.pipe(
        Effect.timeoutOrElse({
          duration: MEASURE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HtmlRenderBrowserError({
                reason: `measuring took longer than ${MEASURE_TIMEOUT}`,
              }),
            ),
        }),
      );
      return (
        measured && {
          ...measured,
          heights: measured.heights.toSorted(([left], [right]) => left - right),
        }
      );
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not measure an HTML render; publishing it without heights.", {
        cause,
      }).pipe(Effect.as(undefined)),
    ),
  );

  const readPageFile = Effect.fn("HtmlRender.readPageFile")(function* (filePath: string) {
    const unreadable = new HtmlRenderFileError({ path: filePath });
    const [primary, fallback] = filePathCandidatesFor(filePath).filter((candidate) =>
      path.isAbsolute(candidate),
    );
    if (primary === undefined) return yield* unreadable;
    // Check the resolved file, so a symlink named .html cannot reach another file.
    const realPath = yield* fileSystem.realPath(primary).pipe(
      Effect.catchIf(
        (cause) =>
          fallback !== undefined &&
          (cause.reason._tag === "NotFound" ||
            (cause.reason._tag === "Unknown" &&
              Predicate.hasProperty(cause.reason.cause, "code") &&
              cause.reason.cause.code === "ENAMETOOLONG")),
        () => fileSystem.realPath(fallback!),
      ),
      Effect.mapError((cause) =>
        cause.reason._tag === "NotFound"
          ? new HtmlRenderFileNotFoundError({ path: filePath, cause })
          : new HtmlRenderFileError({ path: filePath, cause }),
      ),
    );
    if (!HTML_FILE_EXTENSION.test(realPath) || (yield* isServerInternalPath(realPath))) {
      return yield* unreadable;
    }
    // Open without following links and recheck the path, so a link or FIFO swapped in is refused.
    const html = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* openMediaFile(realPath).pipe(
          Effect.mapError((cause) => new HtmlRenderFileError({ path: filePath, cause })),
        );
        // Unlike client reads, the caller may be sandboxed: a second hard link could give any
        // file an .html name.
        if (file === null || file.info.nlink !== 1n) return yield* unreadable;
        if (file.info.size > BigInt(MAX_PAGE_BYTES)) {
          return yield* new HtmlRenderFileTooLargeError({
            path: filePath,
            sizeBytes: Number(file.info.size),
          });
        }
        // One read may return fewer bytes, so fill up to the checked size; growth past it is ignored.
        return yield* Effect.tryPromise({
          try: async () => {
            const buffer = Buffer.alloc(Number(file.info.size));
            let filled = 0;
            while (filled < buffer.length) {
              const { bytesRead } = await file.handle.read(buffer, filled, buffer.length - filled);
              if (bytesRead === 0) break;
              filled += bytesRead;
            }
            return buffer.toString("utf8", 0, filled);
          },
          catch: (cause) => new HtmlRenderFileError({ path: filePath, cause }),
        });
      }),
    );
    return HTML_DOCUMENT_START.test(html) ? html : yield* unreadable;
  });

  const readGuestPageFile = Effect.fn("HtmlRender.readGuestPageFile")(function* (
    vmThreadId: ThreadId,
    path: string,
  ) {
    const unreadable = new HtmlRenderGuestFileError({ path });
    const [primary, fallback] = filePathCandidatesFor(path).filter((candidate) =>
      HTML_FILE_EXTENSION.test(candidate),
    );
    if (primary === undefined) return yield* unreadable;
    const read = (file: string) =>
      vmFiles.readAgentFile(vmThreadId, { path: file, maxBytes: MAX_PAGE_BYTES + 1 });
    const { bytes, size } = yield* read(primary).pipe(
      Effect.catchIf(
        (cause) => fallback !== undefined && cause.reason === "not-found",
        () => read(fallback!),
      ),
      Effect.mapError((cause) =>
        cause.reason === "not-found"
          ? new HtmlRenderFileNotFoundError({ path, cause })
          : new HtmlRenderGuestFileError({
              path,
              cause,
              ...(cause.reason === "unavailable" ? { unavailable: cause.message } : {}),
            }),
      ),
    );
    if (bytes.byteLength > MAX_PAGE_BYTES) {
      return yield* new HtmlRenderFileTooLargeError({
        path,
        sizeBytes: Math.max(size, bytes.byteLength),
      });
    }
    const html = new TextDecoder().decode(bytes);
    return HTML_DOCUMENT_START.test(html) ? html : yield* unreadable;
  });

  const guestImages = (vmThreadId: ThreadId): ImageFiles => ({
    size: (path) =>
      vmFiles.readAgentFile(vmThreadId, { path, maxBytes: 0 }).pipe(
        Effect.map((file) => file.size),
        Effect.option,
      ),
    read: (path, maxBytes) =>
      vmFiles.readAgentFile(vmThreadId, { path, maxBytes }).pipe(
        Effect.map((file) => file.bytes),
        Effect.option,
      ),
  });

  const readSource = (input: HtmlRenderSource, vmThreadId: ThreadId | undefined) =>
    "html" in input
      ? Effect.succeed(input.html)
      : vmThreadId === undefined
        ? readPageFile(input.path)
        : readGuestPageFile(vmThreadId, input.path);

  // The bootstrap goes in first so its head scan never runs over inlined image data.
  const inline = (html: string, localImages: boolean, vmThreadId: ThreadId | undefined) => {
    const page = injectHtmlRenderBootstrap(html);
    if (vmThreadId === undefined) {
      return inlineLocalImages(page, localImages ? hostImages(fileSystem) : undefined);
    }
    // The page can name any number of files, and each is a command in the guest.
    return inlineLocalImages(page, localImages ? guestImages(vmThreadId) : undefined).pipe(
      Effect.timeoutOrElse({
        duration: GUEST_IMAGES_TIMEOUT,
        orElse: () => Effect.fail(new HtmlRenderGuestImagesTimeoutError()),
      }),
    );
  };

  const prepareFor = Effect.fn("HtmlRender.prepareFor")(function* (
    html: string,
    localImages: boolean,
    vmThreadId: ThreadId | undefined,
  ) {
    yield* rejectViewportHeight(html);
    const inlined = yield* inline(html, localImages, vmThreadId);
    if (inlined.missing.length > 0) {
      return yield* new HtmlRenderImagesNotFoundError({ paths: inlined.missing });
    }
    return inlined.html;
  });

  // Counted on disk: a guest can call html_render past its agent, so no turn may name the page.
  const checkVmThreadStore = Effect.fn("HtmlRender.checkVmThreadStore")(
    function* (vmThreadId: ThreadId, html: string) {
      const pages = storedHtmlRenderIds(
        vmThreadId,
        yield* fileSystem.readDirectory(config.attachmentsDir),
      );
      const sizes = yield* Effect.forEach(
        pages,
        (page) =>
          fileSystem
            .stat(path.join(config.attachmentsDir, `${page}.html`))
            .pipe(Effect.map((info) => Number(info.size))),
        { concurrency: 8 },
      );
      const sizeBytes = sizes.reduce((total, size) => total + size, 0);
      if (
        pages.length >= MAX_VM_THREAD_PAGES ||
        sizeBytes + Buffer.byteLength(html) > MAX_VM_THREAD_PAGE_BYTES
      ) {
        return yield* new HtmlRenderStoreFullError({ pages: pages.length, sizeBytes });
      }
    },
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(new HtmlRenderStoreError({ cause })),
    }),
  );

  const publish = Effect.fn("HtmlRender.publish")(function* (
    input: Parameters<HtmlRender["Service"]["publish"]>[0],
  ) {
    const vmThreadId = input.vm ? input.threadId : undefined;
    const source = yield* readSource(input, vmThreadId);
    const html = yield* prepareFor(source, input.localImages, vmThreadId);
    if (vmThreadId !== undefined) yield* checkVmThreadStore(vmThreadId, html);
    // The `-html` id suffix makes the asset route serve it as a sandboxed text/html document.
    const attachmentId = createHtmlRenderAttachmentId(input.threadId);
    const filePath =
      attachmentId === null
        ? null
        : resolveAttachmentRelativePath({
            attachmentsDir: config.attachmentsDir,
            relativePath: `${attachmentId}.html`,
          });
    if (attachmentId === null || filePath === null) {
      return yield* new HtmlRenderStoreError({ cause: new Error("Invalid thread id.") });
    }
    const baseReference: HtmlRenderReference = {
      attachmentId,
      title: input.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
      height: clampHtmlRenderHeight(input.height),
    };
    let proxy: VmPageProxy | undefined;
    // Also after a failed measurement: without it, the page could end in one of its own.
    const storeAskedHosts = Effect.suspend(() =>
      vmThreadId === undefined
        ? Effect.void
        : fileSystem.writeFileString(filePath, askedHostsEnd(proxy?.asked ?? []), { flag: "a" }),
    ).pipe(Effect.mapError((cause) => new HtmlRenderStoreError({ cause })));
    return yield* fileSystem.writeFileString(filePath, html).pipe(
      Effect.mapError((cause) => new HtmlRenderStoreError({ cause })),
      Effect.uninterruptible,
      Effect.andThen(
        measure(html, vmThreadId, (opened) => {
          proxy = opened;
        }),
      ),
      Effect.tap(() => storeAskedHosts),
      Effect.tap((measured) =>
        measured?.text
          ? fileSystem.writeFileString(extractedTextPath(filePath), measured.text).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not save HTML render text for Find.", {
                  attachmentId,
                  cause,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.andThen((measured) => {
        const reference: HtmlRenderReference = {
          ...baseReference,
          ...(measured === undefined ? {} : { heights: measured.heights }),
        };
        return mcpSessions
          .recordHtmlRender(
            input.threadId,
            {
              html: source,
              path: "path" in input ? input.path : undefined,
              title: input.title,
              height: input.height,
            },
            reference,
          )
          .pipe(
            Effect.as({
              ...reference,
              ...(proxy === undefined || proxy.downloadOnly.size === 0
                ? {}
                : { note: downloadOnlyNote(proxy.downloadOnly) }),
            }),
          );
      }),
      // An interrupted publish must leave neither an attachment nor a recoverable reference.
      Effect.onError(() =>
        Effect.all(
          [
            removeAttachmentFiles(fileSystem, filePath).pipe(Effect.ignore),
            mcpSessions.takeHtmlRender(input.threadId, input, baseReference).pipe(Effect.ignore),
          ],
          { discard: true },
        ),
      ),
    );
  });

  const preview = Effect.fn("HtmlRender.preview")(function* (
    input: Parameters<HtmlRender["Service"]["preview"]>[0],
  ) {
    // Its files and its network are the thread's, so a VM page without one is a bug, not a host page.
    if (input.vm && input.threadId === undefined) {
      return yield* Effect.die(new Error("A VM thread's page needs its thread."));
    }
    const vmThreadId = input.vm ? input.threadId : undefined;
    const width = Math.min(
      MAX_PREVIEW_WIDTH,
      Math.max(MIN_PREVIEW_WIDTH, Math.round(input.width ?? HTML_RENDER_COLUMN_WIDTH)),
    );
    const viewerTheme =
      input.threadId === undefined ? undefined : threadViewers.previewTheme(input.threadId);
    const appearance = input.appearance ?? viewerTheme?.appearance ?? "dark";
    const source = yield* readSource(input, vmThreadId);
    yield* rejectViewportHeight(source);
    const inlined = yield* inline(source, input.localImages, vmThreadId);
    const baseTheme = htmlRenderTheme(
      appearance === "light" ? T3_CODE_LIGHT_THEME_COLORS : T3_CODE_DARK_THEME_COLORS,
      appearance,
      HTML_RENDER_MEASURE_FONTS,
    );
    const theme =
      viewerTheme?.appearance === appearance
        ? {
            appearance,
            variables: Object.fromEntries(
              Object.entries(baseTheme.variables).map(([key, value]) => [
                key,
                key === "--radius" || key.startsWith("--font-")
                  ? value
                  : (viewerTheme.colors[key] ?? value),
              ]),
            ),
          }
        : baseTheme;
    const page = {
      html: inlined.html,
      width,
      urlFragment: htmlRenderThemeFragment(theme),
      appearance,
    };
    let proxy: VmPageProxy | undefined;
    const onProxy = (opened: VmPageProxy | undefined) => {
      proxy = opened;
    };
    const screenshot = yield* inFlatpak
      ? onDesktop(vmThreadId, (desktop, thread, opened) => {
          onProxy(opened);
          return desktop.drawPage({ ...page, ...thread });
        })
      : captureHeadless(page, vmThreadId, onProxy);
    const downloadOnly = proxy?.downloadOnly ?? new Set<string>();
    return {
      ...screenshot,
      ...(downloadOnly.size === 0
        ? {}
        : {
            consoleMessages: [
              ...screenshot.consoleMessages,
              { level: "warning" as const, text: downloadOnlyNote(downloadOnly) },
            ],
          }),
      width,
      ...(inlined.missing.length === 0 ? {} : { missingImages: inlined.missing }),
    } satisfies HtmlPreview;
  });

  const onePerVmThread =
    <Input extends HtmlRenderCaller & { readonly threadId?: ThreadId | undefined }, A, E>(
      run: (input: Input) => Effect.Effect<A, E>,
    ) =>
    (input: Input) =>
      input.vm && input.threadId !== undefined
        ? vmThreads.withLock(input.threadId, run(input))
        : run(input);

  return HtmlRender.of({
    prepare: Effect.fn("HtmlRender.prepare")((html, localImages) =>
      prepareFor(html, localImages, undefined),
    ),
    publish: onePerVmThread(publish),
    preview: onePerVmThread(preview),
  });
});

export const layer = Layer.effect(HtmlRender, make);
