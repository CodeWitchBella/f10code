// oxlint-disable effecttsgo/node-builtin-import -- plain local servers stand in for LAN services.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { NO_NETWORK_ARGS } from "@t3tools/shared/headlessChromeArgs";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as VmProxy from "@t3tools/vm-firecracker/proxy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as NodeDgram from "node:dgram";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeURL from "node:url";
import { chromium } from "playwright-core";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "./HtmlRender.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as VmNetworkProxy from "../vm/VmNetworkProxy.ts";
import * as VmWorkspaceFiles from "../vm/VmWorkspaceFiles.ts";

const vmThreadId = ThreadId.make("thread-html-vm");

/** The guest's files by path, for the VM thread only, as `readAgentFile` answers. */
const layerGuestFiles = (files: Readonly<Record<string, string | Uint8Array>>) =>
  Layer.succeed(VmWorkspaceFiles.VmWorkspaceFiles, {
    ...VmWorkspaceFiles.VmWorkspaceFiles.defaultValue(),
    readAgentFile: (threadId, { path, maxBytes }) => {
      const file = threadId === vmThreadId ? files[path] : undefined;
      const bytes = typeof file === "string" ? new TextEncoder().encode(file) : file;
      return bytes === undefined
        ? Effect.fail(
            new VmWorkspaceFiles.VmAgentFileError({
              path,
              reason: "not-found",
              detail: "Missing.",
            }),
          )
        : Effect.succeed({ bytes: bytes.subarray(0, maxBytes), size: bytes.length });
    },
  });

const TEST_BROWSER_ENV = "T3CODE_TEST_HEADLESS_SHELL";

const layerHtmlRender = (
  executable?: string,
  installed: Effect.Effect<Option.Option<string>> = Effect.succeed(
    Option.fromUndefinedOr(executable),
  ),
) =>
  HtmlRender.layer.pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable:
            executable === undefined
              ? Effect.die("This test has no preview browser.")
              : Effect.succeed(executable),
          installed,
          installing: Effect.succeedNone,
        }),
      ),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-html-render-" })),
    Layer.provideMerge(NodeServices.layer),
  );
const layerTest = layerHtmlRender();

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("HtmlRender", () => {
  it.effect("refuses to read an existing local image for a caller without local images", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const png = path.join(directory, "private.png");
      yield* fileSystem.writeFile(png, PNG_BYTES);

      for (const html of [
        `<img src="${png}">`,
        `<p title="<head>">"${png}"</p>`,
        `<math><annotation-xml encoding="application/xml" title='Example encoding="text/html"'><title/></annotation-xml></math><img src="${png}">`,
        `<svg><mi><title/></mi></svg><img src="${png}">`,
      ]) {
        const error = yield* htmlRender.prepare(html, false).pipe(Effect.flip);
        expect(error._tag, html).toBe("HtmlRenderLocalImagesDeniedError");
      }
      yield* htmlRender.prepare(`<div title="Saved to '/t3-missing/a.png'"></div>`, false);
      yield* htmlRender.prepare(`<${"a".repeat(1_000_000)}<p>`, false);
      yield* htmlRender.prepare(
        `<svg><foreignObject><textarea>Example: <style></textarea><p>Saved "${png}"</p></foreignObject></svg>`,
        false,
      );
      yield* htmlRender.prepare(
        `<title>Saved "${png}"</title><textarea>Saved "${png}" and '/t3-missing/a.png'</textarea><plaintext>Saved "${png}"`,
        false,
      );
      yield* htmlRender.prepare(
        `<svg><foreignObject><textarea/>Example: <img src="${png}"></textarea></foreignObject></svg>`,
        false,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("inlines local images by absolute path and leaves URLs and relative paths alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const png = path.join(directory, "shot.png");
      const ampersandPng = path.join(directory, "a&b.png");
      const copyPng = path.join(directory, "a&copy.png");
      const literalEntityPng = path.join(directory, "a&amp;b.png");
      const svg = path.join(directory, "logo.svg");
      const encodedPng = path.join(directory, "sh%6Ft.png");
      const literalPercent = path.join(directory, "100%25.png");
      const ampersandPngBytes = new Uint8Array([...PNG_BYTES, 0x01]);
      const commented = `<!-- 📸\r\n<img src="/t3-missing/shot.png"> -->`;
      const quotedInText = `<p>Saved as "${png}"; delete '/t3-missing/old.png' first.</p>`;
      const quotedInAttr = `<div title="Saved as '${png}' or url(/t3-missing/old.png)" alt="/t3-missing/whole.png">Done</div>`;
      const quotedInTitle = `<title>Shots "${png}" and '/t3-missing/title.png'</title>`;
      const quotedInTextareaBody = `Saved as "${png}" and '/t3-missing/body.png'`;
      yield* fileSystem.writeFile(png, PNG_BYTES);
      yield* fileSystem.writeFile(ampersandPng, ampersandPngBytes);
      yield* fileSystem.writeFile(copyPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalEntityPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalPercent, PNG_BYTES);
      yield* fileSystem.writeFileString(svg, "<svg/>");
      const kept = [
        "https://example.com/a.png",
        "//cdn.example.com/b.png",
        "./c.png",
        "data:image/png;base64,AAAA",
      ];

      const prepared = yield* htmlRender.prepare(
        [
          `<!doctype html><html><head>${quotedInTitle}</head><body>`,
          `${commented}<img src="${path.join(directory, "sh&#111;t.png")}"><img src="${encodedPng}"><img src="${svg}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svg})"></div><div style="background:url(${svg}#mark)"></div>`,
          `<img src="${literalEntityPng}"><div style="background:url(${literalEntityPng})"></div>`,
          `<img alt="literal ampersand" src="${path.join(directory, "a&amp;copy.png")}">`,
          `<style>.shot{background:url(${literalEntityPng})}</style>`,
          `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${png})}</style>`,
          `<textarea title="Saved to '/t3-missing/attr.png'" style="background:url(${png})">${quotedInTextareaBody}</textarea>`,
          `<svg xmlns="http://www.w3.org/2000/svg"><title/></svg><title>Also '/t3-missing/second-title.png'</title><img alt="after svg" src="${png}">`,
          `<svg><title>Icon</svg><img alt="after unclosed svg title" src="${png}">`,
          `<svg><script/></svg><svg><style data-base=/assets/>.s{background:url(${png})}</style></svg><img alt="after svg script and style" src="${png}">`,
          `<svg><script><![CDATA[const icon = "<svg></svg>"; new Image().src = "${png}";]]></script></svg>`,
          `<!--><img src="${png}"><!-- note --!><img src="${png}">`,
          `<script>const marker = '<!--'; const shots = ['${png}', \`${svg}\`, '${literalPercent}', '${literalEntityPng}'];</script>`,
          ...kept.map((src) => `<img src="${src}">`),
          "</body></html>",
        ].join(""),
        true,
      );

      const pngUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const ampersandPngUri = `data:image/png;base64,${Base64.encode(ampersandPngBytes)}`;
      const svgUri = `data:image/svg+xml;base64,${Base64.encode("<svg/>")}`;
      expect(prepared).toContain(`${commented}<img src="${pngUri}"><img src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${ampersandPngUri}">`);
      expect(prepared).toContain(`<img alt="literal ampersand" src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${svgUri}#svgView(viewBox(0,0,64,64))">`);
      expect(prepared).toContain(`<!--><img src="${pngUri}"><!-- note --!><img src="${pngUri}">`);
      expect(prepared).toContain(`url(${svgUri})`);
      expect(prepared).toContain(`url(${svgUri}#mark)`);
      expect(prepared).toContain(`<div style="background:url(${ampersandPngUri})"></div>`);
      expect(prepared).toContain(`<style>.shot{background:url(${pngUri})}</style>`);
      expect(prepared).toContain(
        `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${pngUri})}</style>`,
      );
      expect(prepared).toContain(`['${pngUri}', \`${svgUri}\`, '${pngUri}', '${pngUri}']`);
      expect(prepared).toContain(
        `<textarea title="Saved to '/t3-missing/attr.png'" style="background:url(${pngUri})">${quotedInTextareaBody}</textarea>`,
      );
      expect(prepared).toContain(quotedInTitle);
      expect(prepared).toContain(`<img alt="after svg" src="${pngUri}">`);
      expect(prepared).toContain(`<img alt="after unclosed svg title" src="${pngUri}">`);
      expect(prepared).toContain(
        `<svg><script/></svg><svg><style data-base=/assets/>.s{background:url(${pngUri})}</style></svg><img alt="after svg script and style" src="${pngUri}">`,
      );
      expect(prepared).toContain(`new Image().src = "${pngUri}";]]>`);
      expect(
        prepared
          .replace(quotedInText, "")
          .replace(quotedInAttr, "")
          .replace(quotedInTitle, "")
          .replace(quotedInTextareaBody, ""),
      ).not.toContain(directory);
      for (const src of kept) expect(prepared).toContain(`<img src="${src}">`);
      expect(prepared.indexOf("<head>")).toBeLessThan(prepared.indexOf('<style id="t3-theme">'));
      expect(prepared.indexOf('<style id="t3-theme">')).toBeLessThan(prepared.indexOf("<title>"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects viewport height units, which make the fitted frame grow without end", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      for (const page of [
        "<style>main{min-height:100vh}</style>",
        "<style media=screen>main{height: calc(100dvh - 2rem)}",
        '<style media="(width > 400px)">main{height:100vh}</style>',
        "<div style='top:.5svh'></div>",
        "<div style=height:100vh></div>",
        "<style>main{min-height:100vmax}</style>",
        "<div style='height:calc(100dvmax - 1rem)'></div>",
        "<style>main{block-size:100vb}</style>",
        "<div style='margin-top:-50vh'></div>",
        "<style-guide style='height:100vh'><p>hi</p></style-guide>",
        "<script>box.innerHTML = \"<div style='height:100vh'></div>\";</script>",
        '<script type="text/plain" style="display:block;height:100vh">example</script>',
        `<div title=it's style="height:100vh">hi</div>`,
        '<div data-x=foo="bar style="height:100vh">hi</div>',
        "<main style='min-height:+100vh'></main>",
        "<main style='min-height:1e2vh'></main>",
        "<style>main{min-height:1e+2vh}</style>",
        '<style>p::after{content:"\\\\"}main{height:100vh}</style>',
        "<style>/* don't */main{height:100vh}/* it's */</style>",
        "<style>main{height:/* full */100vh}</style>",
        "<style>p{font:14px/3vh sans-serif}</style>",
        `<main style="height:/* full */100vh">x</main>`,
        "<style>main{background:url(https://example.com/*);height:100vh}</style>",
        "<style>.x\\'y{height:100vh;--label:'ok'}</style>",
        `<main style="--a:&quot;'&quot;;height:100vh;--b:&quot;'&quot;">x</main>`,
        `<script>document.write("<style>" + 'main{height:100vh}' + "</style>");</script>`,
      ]) {
        const error = yield* htmlRender.prepare(page, true).pipe(Effect.flip);
        expect(error).toBeInstanceOf(HtmlRender.HtmlRenderViewportHeightError);
      }
      yield* htmlRender.prepare(
        '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC"><div style="background:url(&quot;data:image/png;base64,AB1vh+2vh/3vhC&quot;)"></div>',
        true,
      );
      yield* htmlRender.prepare(
        '<style>.h-100vmax,.min-h-100vb,.h\\+100vh,.h\\/100vh{height:200px}</style><main class="h-100vmax">hi</main>',
        true,
      );
      yield* htmlRender.prepare(
        "<p>Avoid 100vh here.</p><!-- <div style=\"height:100vh\"></div> --><script>const unit = '100vh';</script>",
        true,
      );
      yield* htmlRender.prepare(
        "<!doctype html><html><body><style-guide><p>Avoid 100vh here.</p></style-guide></body></html>",
        true,
      );
      yield* htmlRender.prepare(
        "<style-guide title=\"Example style='height:100vh'\">ok</style-guide>",
        true,
      );
      yield* htmlRender.prepare(
        "<script>const markup = '<!-- <div style=\"height:100vh\"></div> -->';</script>",
        true,
      );
      yield* htmlRender.prepare(`<style>${"1".repeat(200_000)}vx</style>`, true);
      yield* htmlRender.prepare(
        `<style>p::after{content:"\\"100vh\\""}</style><p>Unit: </p>`,
        true,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists every local image it cannot read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const folder = path.join(directory, "folder.png");
      yield* fileSystem.makeDirectory(folder);
      const missing = path.join(directory, "missing.jpg");
      const missingSvg = path.join(directory, "missing.svg");
      const secret = path.join(directory, "secret.png");
      yield* fileSystem.writeFileString(secret, "API_KEY=abc123");
      const report = path.join(directory, "report.svg");
      yield* fileSystem.writeFileString(report, "<!doctype html><body><svg></svg>API_KEY=abc123");
      const config = path.join(directory, "config.svg");
      yield* fileSystem.writeFileString(
        config,
        '<!DOCTYPE config [<!ENTITY a "a"><!ENTITY b "]><svg/>">]><config>API_KEY=abc123</config>',
      );
      const stalling = path.join(directory, "stalling.svg");
      yield* fileSystem.writeFileString(stalling, `${"<?p?>".repeat(40)}<config><svg/></config>`);
      const unclosed = path.join(directory, "unclosed.svg");
      yield* fileSystem.writeFileString(unclosed, '<!DOCTYPE svg [<!ENTITY a "x><svg/>');
      const upper = path.join(directory, "upper.svg");
      yield* fileSystem.writeFileString(upper, "<SVG/>API_KEY=abc123");
      const longer = path.join(directory, "longer.svg");
      yield* fileSystem.writeFileString(longer, "<svg\u00e9/>API_KEY=abc123");

      const error = yield* htmlRender
        .prepare(
          `<img title="<!--" src="${missing}"><img src="${missingSvg}#svgView(viewBox(0,0,64,64))"><img src='${folder}'><img src="C:\\nope\\shot.webp"><img src="${secret}"><img src="${report}"><img src="${config}"><img src="${stalling}"><img src="${unclosed}"><img src="${upper}"><img src="${longer}"><img src="/%2Fattacker/share/shot.png">`,
          true,
        )
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
      expect(error._tag === "HtmlRenderImagesNotFoundError" && error.paths).toEqual([
        missing,
        missingSvg,
        folder,
        "C:\\nope\\shot.webp",
        secret,
        report,
        config,
        stalling,
        unclosed,
        upper,
        longer,
        "/%2Fattacker/share/shot.png",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes the prepared page as an html thread attachment", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-render");
      const session = {
        environmentId: EnvironmentId.make("html-render-environment"),
        threadId,
        providerSessionId: "first-credential",
        providerInstanceId: ProviderInstanceId.make("claude"),
        endpoint: "http://localhost:8311/mcp",
        authorizationHeader: "Bearer first-token",
        browserToolsAvailable: false,
      };
      yield* mcpSessions.set(session);

      const reference = yield* htmlRender.publish({
        localImages: true,
        vm: false,
        threadId,
        html: `<p>Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      });

      expect(reference).toEqual({
        attachmentId: expect.any(String),
        title: "Revenue",
        height: 2_000,
      });
      const stored = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: reference.attachmentId,
      });
      expect(stored?.endsWith(".html")).toBe(true);
      const html = yield* fileSystem.readFileString(stored ?? "");
      expect(html).toContain('<style id="t3-theme">');
      expect(html).toContain("<p>Quarterly revenue</p>");
      // Antigravity reports the call without its result, so the thread's
      // provider session keeps the page for one call with these arguments.
      const page = {
        html: `<p>Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      };
      expect(
        yield* mcpSessions.takeHtmlRender(threadId, {
          ...page,
          html: page.html.replace("revenue", "expense"),
        }),
      ).toBe(undefined);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reference);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      const reused = yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      yield* mcpSessions.set({ ...session, browserToolsAvailable: true });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reused);
      const first = yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      const second = yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);

      yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      yield* mcpSessions.set({
        ...session,
        providerSessionId: "replacement-credential",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        authorizationHeader: "Bearer replacement-token",
      });
      const replacement = yield* htmlRender.publish({
        localImages: true,
        vm: false,
        threadId,
        ...page,
      });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(replacement);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      // Clearing the thread's MCP session drops the pages it kept.
      yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      yield* mcpSessions.clear(threadId);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes a page from an .html file as a snapshot that path calls recover", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-path");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const file = path.join(directory, "report.html");
      yield* fileSystem.writeFileString(file, "<!doctype html><p>First draft</p>");
      const page = { path: file, title: "Report", height: 300 };

      const first = yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      yield* fileSystem.writeFileString(file, "<!doctype html><p>Second draft</p>");
      const second = yield* htmlRender.publish({ localImages: true, vm: false, threadId, ...page });
      const inline = { html: "<!doctype html><p>First draft</p>", title: "Report", height: 300 };
      const inlineReference = yield* htmlRender.publish({
        localImages: true,
        vm: false,
        threadId,
        ...inline,
      });

      const stored = yield* fileSystem.readFileString(
        resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: first.attachmentId,
        }) ?? "",
      );
      expect(stored).toContain("<p>First draft</p>");
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, path: `${file}x` })).toBe(
        undefined,
      );
      for (const html of [inline.html, false]) {
        expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html })).toBe(undefined);
      }
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...inline, path: null })).toEqual(
        inlineReference,
      );
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html: null })).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses anything but a regular, singly linked .html file of at most 25 MiB", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-path-guard");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const page = path.join(directory, "page.html");
      yield* fileSystem.writeFileString(page, "<!doctype html><p>linked</p>");
      const hardLinked = path.join(directory, "linked.html");
      yield* fileSystem.link(page, hardLinked);
      // `mv .env renamed.html` keeps one link and an .html name; only its bytes give it away.
      const renamed = path.join(directory, "renamed.html");
      yield* fileSystem.writeFileString(renamed, "API_KEY=abc123\n");
      const folder = path.join(directory, "folder.html");
      yield* fileSystem.makeDirectory(folder);
      const internal = path.join(config.secretsDir, "page.html");
      yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(internal, "<!doctype html><p>internal</p>");

      for (const file of [
        "page.html",
        "//attacker/share/page.html",
        secret,
        hardLinked,
        renamed,
        folder,
        internal,
      ]) {
        const error = yield* htmlRender
          .publish({ localImages: true, vm: false, threadId, path: file, title: "X", height: 200 })
          .pipe(Effect.flip);
        expect(error, file).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
      }
      const huge = path.join(directory, "huge.html");
      yield* fileSystem.writeFileString(huge, "");
      yield* fileSystem.truncate(huge, 25 * 1024 * 1024 + 1);
      const tooLarge = yield* htmlRender
        .publish({ localImages: true, vm: false, threadId, path: huge, title: "X", height: 200 })
        .pipe(Effect.flip);
      expect(tooLarge).toBeInstanceOf(HtmlRender.HtmlRenderFileTooLargeError);
      expect(tooLarge.message).toBe(`${huge} is 25.1 MiB; a page must be at most 25.0 MiB.`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("tells a missing page apart from a page that is not a full document", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-path-missing");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const missing = path.join(directory, "missing.html");
      const fragment = path.join(directory, "fragment.html");
      yield* fileSystem.writeFileString(fragment, "<p>hi</p>");

      const publish = (file: string) =>
        htmlRender
          .publish({ localImages: true, vm: false, threadId, path: file, title: "X", height: 200 })
          .pipe(Effect.flip);
      const missingError = yield* publish(missing);
      const fragmentError = yield* publish(fragment);

      expect(missingError.message).toMatch(/does not exist|not found/i);
      expect(fragmentError.message).not.toMatch(/does not exist|not found/i);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)("refuses an .html symlink to another file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const symlinked = path.join(directory, "symlinked.html");
      yield* fileSystem.symlink(secret, symlinked);

      const error = yield* htmlRender
        .publish({
          localImages: true,
          vm: false,
          threadId: ThreadId.make("thread-html-path-link"),
          path: symlinked,
          title: "X",
          height: 200,
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads a VM thread's page and images in its guest, never on the host", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-host-" });
      const hostPage = path.join(directory, "page.html");
      const hostImage = path.join(directory, "shot.png");
      yield* fileSystem.writeFileString(hostPage, "<!doctype html><p>host</p>");
      yield* fileSystem.writeFile(hostImage, PNG_BYTES);
      const page = { threadId: vmThreadId, vm: true, localImages: true, title: "X", height: 200 };

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const reference = yield* htmlRender.publish({ ...page, path: "/workspace/page.html" });
        const stored = yield* fileSystem.readFileString(
          path.join(config.attachmentsDir, `${reference.attachmentId}.html`),
        );
        expect(stored).toContain(`<img src="data:image/png;base64,${Base64.encode(PNG_BYTES)}">`);

        for (const [source, error] of [
          [{ path: hostPage }, "HtmlRenderFileNotFoundError"],
          [{ html: `<img src="${hostImage}">` }, "HtmlRenderImagesNotFoundError"],
          [{ html: `<img src="/workspace/key.png">` }, "HtmlRenderImagesNotFoundError"],
          [{ html: `<img src="/workspace/big.png">` }, "HtmlRenderImageTooLargeError"],
          [{ path: "/workspace/big.html" }, "HtmlRenderFileTooLargeError"],
          [{ path: "/workspace/env.html" }, "HtmlRenderGuestFileError"],
        ] as const) {
          const refused = yield* Effect.flip(htmlRender.publish({ ...page, ...source }));
          expect(refused._tag).toBe(error);
        }
      }).pipe(
        Effect.provide(
          layerHtmlRender().pipe(
            Layer.provide(
              layerGuestFiles({
                "/workspace/page.html": '<!doctype html><img src="/workspace/shot.png">',
                "/workspace/shot.png": PNG_BYTES,
                "/workspace/key.png": "PRIVATE KEY",
                "/workspace/big.png": new Uint8Array(10 * 1024 * 1024 + 1),
                "/workspace/big.html": new Uint8Array(25 * 1024 * 1024 + 1),
                "/workspace/env.html": "API_KEY=abc123",
              }),
            ),
          ),
        ),
      );
      // A server that has no way into guests reads nothing, rather than the host's file.
      const refused = yield* HtmlRender.HtmlRender.pipe(
        Effect.flatMap((htmlRender) => htmlRender.publish({ ...page, path: hostPage })),
        Effect.flip,
        Effect.provide(layerTest),
      );
      expect(refused._tag).toBe("HtmlRenderGuestFileError");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("scans a hostile 25 MiB page in linear time", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      // Took two minutes while one pattern both found a reference and judged its path.
      const block = `"/'/\`/${".svg#".repeat(408)}${"x".repeat(2_060)}`;
      const html = block.repeat(Math.floor((25 * 1024 * 1024) / block.length));
      const prepared = yield* htmlRender.prepare(html, false);
      expect(prepared.endsWith(block)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("judges a page by the images a guest sent, not by the sizes it claimed", () =>
    Effect.gen(function* () {
      const image = new Uint8Array(9 * 1024 * 1024);
      image.set(PNG_BYTES);
      const layerLyingGuest = Layer.succeed(VmWorkspaceFiles.VmWorkspaceFiles, {
        ...VmWorkspaceFiles.VmWorkspaceFiles.defaultValue(),
        readAgentFile: (_, { maxBytes }) =>
          Effect.succeed({ bytes: image.subarray(0, maxBytes), size: 8 }),
      });
      const error = yield* HtmlRender.HtmlRender.pipe(
        Effect.flatMap((htmlRender) =>
          htmlRender.publish({
            threadId: vmThreadId,
            vm: true,
            localImages: true,
            // Past the longest string there can be.
            html: '<img src="/tmp/a.png">'.repeat(60),
            title: "X",
            height: 200,
          }),
        ),
        Effect.flip,
        Effect.provide(layerTest.pipe(Layer.provide(layerLyingGuest))),
      );
      expect(error._tag).toBe("HtmlRenderPageTooLargeError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("VM threads draw one page at a time, so other threads always can", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const finish = yield* Deferred.make<void>();
      const layerDesktop = Layer.effect(
        DesktopBrowserChannel.DesktopBrowserChannel,
        Effect.map(DesktopBrowserChannel.DesktopBrowserChannel, (desktop) => ({
          ...desktop,
          drawPage: ({ threadId }: { readonly threadId: string }) =>
            Queue.offer(started, threadId).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as({ png: "", contentHeight: 1, capturedHeight: 1, consoleMessages: [] }),
            ),
        })),
      ).pipe(
        Layer.provide(DesktopBrowserChannel.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-html-slots-" })),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const draw = (threadId: string, vm: boolean) =>
          htmlRender
            .preview({
              html: "<p>hi</p>",
              threadId: ThreadId.make(threadId),
              localImages: true,
              vm,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
        const fibers = [
          yield* draw("vm-1", true),
          yield* draw("vm-2", true),
          yield* draw("host-thread", false),
        ];
        expect([yield* Queue.take(started), yield* Queue.take(started)]).toEqual(["vm-1", "host"]);
        expect(yield* Queue.size(started)).toBe(0);
        yield* Deferred.succeed(finish, undefined);
        yield* Effect.forEach(fibers, Fiber.join);
        expect(yield* Queue.take(started)).toBe("vm-2");
      }).pipe(
        Effect.provide(
          layerTest.pipe(
            Layer.provide(layerDesktop),
            Layer.provide(Layer.succeed(HostProcess.InFlatpak, true)),
          ),
        ),
      );
    }),
  );

  it.effect("limits what one VM thread stores, counting its own pages only", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const publish = (threadId: ThreadId, vm: boolean) =>
        htmlRender.publish({
          threadId,
          vm,
          localImages: true,
          html: "<p>hi</p>",
          title: "X",
          height: 200,
        });
      const other = ThreadId.make(`${vmThreadId}-2`);
      const { attachmentId } = yield* publish(other, true);
      yield* fileSystem.truncate(
        path.join(attachmentsDir, `${attachmentId}.html`),
        250 * 1024 * 1024,
      );
      const own = yield* publish(vmThreadId, true);
      expect((yield* Effect.flip(publish(other, true))).message).toContain("250.0 MiB");
      yield* publish(other, false);

      for (let page = 1; page < 200; page += 1) yield* publish(vmThreadId, true);
      expect((yield* Effect.flip(publish(vmThreadId, true)))._tag).toBe("HtmlRenderStoreFullError");
      yield* fileSystem.remove(path.join(attachmentsDir, `${own.attachmentId}.html`));
      yield* publish(vmThreadId, true);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("starts Chrome sandboxed for a VM thread, whatever the host set, never in Flatpak", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-chrome-" });
      const chrome = path.join(directory, "chrome");
      const log = path.join(directory, "args");
      yield* fileSystem.writeFileString(chrome, `#!/bin/sh\nprintf '%s\\n' "$*" >>'${log}'\n`);
      yield* fileSystem.chmod(chrome, 0o755);
      const limits: Array<number | undefined> = [];
      const agentScope = AgentScope.defaultValue();
      const draw = Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        for (const vm of [false, true]) {
          const page = { html: "<p>hi</p>", threadId: vmThreadId, localImages: true, vm };
          yield* Effect.flip(htmlRender.preview(page));
          // Measures its heights, and does without when that fails.
          yield* htmlRender.publish({ ...page, title: "X", height: 200 });
        }
      });
      for (const inFlatpak of [true, false]) {
        yield* draw.pipe(
          Effect.provide(
            layerHtmlRender(chrome).pipe(
              Layer.provide(
                Layer.succeed(HostProcess.Environment, { T3CODE_SERVER_BROWSER_SANDBOX: "0" }),
              ),
              Layer.provide(Layer.succeed(HostProcess.InFlatpak, inFlatpak)),
              Layer.provide(
                Layer.succeed(AgentScope, {
                  ...agentScope,
                  wrap: (command) => {
                    limits.push(command.memoryMaxBytes);
                    return agentScope.wrap(command);
                  },
                }),
              ),
            ),
          ),
        );
        if (inFlatpak) expect(yield* fileSystem.exists(log)).toBe(false);
      }
      const starts = (yield* fileSystem.readFileString(log))
        .split("\n")
        .filter((args) => args.includes("--headless"));
      expect(starts.map((args) => args.includes("--no-sandbox"))).toEqual([
        true,
        true,
        false,
        false,
      ]);
      expect(limits).toEqual([2 * 1024 ** 3, 2 * 1024 ** 3]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("gives a VM thread's page its allowlist and nothing else", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      let connections = 0;
      const local = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer((socket) => {
            connections += 1;
            socket.destroy();
          });
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
      );
      const address = local.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const dialed: Array<string> = [];
      const servePage = () =>
        VmProxy.servePage({
          hosts: Effect.succeed({
            allowlist: ["allowed.example"],
            downloadHosts: [{ host: "download.example" }],
          }),
          lookup: () => Effect.succeed([{ address: "93.184.215.14", family: 4 }]),
          dial: ({ hostname }) => {
            dialed.push(hostname);
            return NodeNet.connect(1, "127.0.0.1");
          },
        }).pipe(Effect.asSome);
      const layerNetwork = Layer.effect(
        VmNetworkProxy.VmNetworkProxy,
        Effect.map(VmNetworkProxy.VmNetworkProxy, (proxy) => ({ ...proxy, servePage })),
      ).pipe(
        Layer.provide(VmNetworkProxy.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-html-vm-" })),
        Layer.provide(NodeServices.layer),
      );
      const urls = [
        "https://allowed.example/a.js",
        "https://blocked.example/b.js",
        "https://download.example/c.js",
        "http://mcp.t3.internal/mcp",
        `http://127.0.0.1:${port}/`,
        `http://localhost:${port}/`,
        `https://[::1]:${port}/`,
      ];
      const render = (html: string) =>
        HtmlRender.HtmlRender.pipe(
          Effect.flatMap((htmlRender) =>
            htmlRender.preview({ html, threadId: vmThreadId, localImages: true, vm: true }),
          ),
          Effect.provide(layerHtmlRender(executable).pipe(Layer.provide(layerNetwork))),
          Effect.map((preview) =>
            preview.consoleMessages.map((message) => message.text).join("\n"),
          ),
        );

      const text = yield* render(
        urls.map((url) => `<script src="${url}"></script><img src="${url}">`).join("") +
          `<script>new WebSocket("ws://127.0.0.1:${port}/");</script>`,
      );

      expect(connections).toBe(0);
      expect(new Set(dialed)).toEqual(new Set(["allowed.example"]));
      expect(text).toContain("network allowlist, so these were blocked: ");
      const refused =
        "download-only hosts, so these were blocked: download.example. This VM thread's network allowlist already covers them, so don't ask the user to add them.";
      expect(text).toContain(refused);
      expect(text.split("allowlist, so these were blocked: ")[1]?.split("\n")[0]).not.toContain(
        "download.example",
      );
      for (const host of ["blocked.example", "mcp.t3.internal", "127.0.0.1", "localhost", "::1"]) {
        expect(text.split("allowlist, so these were blocked: ")[1]).toContain(host);
      }
      expect(text).not.toContain("html_preview has no network");
      expect(yield* render("<p>hi</p>")).toBe("");

      // What it asked for is kept with it, to tell its readers what a change now refuses it.
      const stored = yield* Effect.gen(function* () {
        const { attachmentId, note } = yield* (yield* HtmlRender.HtmlRender).publish({
          html: urls.map((url) => `<img src="${url}">`).join(""),
          threadId: vmThreadId,
          localImages: true,
          vm: true,
          title: "X",
          height: 200,
        });
        expect(note).toContain(refused);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        return yield* (yield* FileSystem.FileSystem).readFileString(
          `${attachmentsDir}/${attachmentId}.html`,
        );
      }).pipe(Effect.provide(layerHtmlRender(executable).pipe(Layer.provide(layerNetwork))));
      const [, asked = ""] = /<!--f10-asked-hosts:([^>]*)-->$/u.exec(stored) ?? [];
      expect(asked.split(",").toSorted()).toEqual(["allowed.example", "download.example"]);
    }),
  );

  it.live("drops a console message too long to read, but not a large screenshot", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      const preview = yield* HtmlRender.HtmlRender.pipe(
        Effect.flatMap((htmlRender) =>
          htmlRender.preview({
            localImages: false,
            vm: false,
            html: `<canvas id="c" width="700" height="1000"></canvas><script>
              const context = c.getContext("2d"), image = context.createImageData(700, 1000);
              for (let at = 0; at < image.data.length; at += 65536)
                crypto.getRandomValues(image.data.subarray(at, at + 65536));
              for (let at = 3; at < image.data.length; at += 4) image.data[at] = 255;
              context.putImageData(image, 0, 0);
              console.log("x".repeat(5e6));
              console.log("net::ERR_PROXY_CONNECTION_FAILED " + "x".repeat(9e5) + " ");
              console.log("short");
            </script>`,
          }),
        ),
        Effect.provide(layerHtmlRender(executable)),
      );
      expect(preview.png.length).toBeGreaterThan(1024 * 1024);
      expect(preview.consoleMessages.map(({ text }) => text.slice(0, 40))).toEqual([
        "The page logged a message that is too lo",
        "net::ERR_PROXY_CONNECTION_FAILED xxxxxxx",
        "short",
        "html_preview has no network, so remote f",
      ]);
    }),
  );

  it.live("keeps every local file but the page itself out of the browser", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-files-" });
        const secret = path.join(directory, "secret.js");
        yield* fileSystem.writeFileString(secret, 'window.secret = "abc123";');
        const secretUrl = NodeURL.pathToFileURL(secret).href;

        const preview = yield* htmlRender.preview({
          localImages: true,
          vm: false,
          html: [
            `<script src="${secretUrl}"></script>`,
            `<iframe src="${secretUrl}" onload="console.log('frame loaded')"></iframe>`,
            '<script>addEventListener("load", () => console.log("secret:", window.secret ?? "none"));</script>',
          ].join(""),
        });

        const texts = preview.consoleMessages.map((message) => message.text);
        expect(texts).toContain("secret: none");
        expect(texts.join(" ")).not.toContain("abc123");
      }).pipe(Effect.scoped, Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("words console messages as Chrome's console does", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const preview = yield* htmlRender.preview({
          localImages: true,
          vm: false,
          html: `<script>
            console.log("%c Loaded", "color: green; font-weight: bold");
            console.error("Invalid DOM property '%s'. Did you mean '%s'?%s", "class", "className", " at ul");
            console.log("%d of %i rows, %f%%", 3, 7.9, 42.5, "extra");
            console.log("100% done %s");
            console.log("%s: %d", "%s", "item", 42);
            console.dir("literal %c", { depth: null });
            console.assert(false, "total is %d", 3);
          </script>`,
        });

        expect(preview.consoleMessages.map(({ text }) => text)).toEqual([
          " Loaded",
          "Invalid DOM property 'class'. Did you mean 'className'? at ul",
          "3 of 7 rows, 42.5% extra",
          "100% done %s",
          "item: 42",
          "literal %c Object",
          "Assertion failed: total is 3",
        ]);
      }).pipe(Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("gives the page no network", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      const requests: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            requests.push(`${request.url} ${request.headers["sec-purpose"] ?? ""}`);
            response.end("<p>LOCAL</p>");
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.close(() => resume(Effect.void));
          }),
      );
      const datagrams: Array<string> = [];
      const udp = yield* Effect.acquireRelease(
        Effect.callback<NodeDgram.Socket>((resume) => {
          const socket = NodeDgram.createSocket("udp4");
          socket.on("message", (message) => datagrams.push(message.toString("hex")));
          socket.bind(0, "127.0.0.1", () => resume(Effect.succeed(socket)));
        }),
        (socket) =>
          Effect.callback<void>((resume) => {
            socket.close(() => resume(Effect.void));
          }),
      );
      const address = server.address();
      const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const stun = `stun:127.0.0.1:${udp.address().port}`;
      const preview = yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        return yield* htmlRender.preview({
          localImages: true,
          vm: false,
          html: [
            `<img src="${origin}/x.png"><iframe src="${origin}/"></iframe>`,
            `<script type="speculationrules">{"prefetch":[{"source":"list","urls":["${origin}/prefetch"]}]}</script>`,
            `<script>fetch("${origin}/").catch(() => {}); new WebSocket("ws${origin.slice(4)}/socket");`,
            `try { const peer = new RTCPeerConnection({ iceServers: [{ urls: "${stun}" }] });`,
            `peer.createDataChannel("x"); peer.createOffer().then((offer) => peer.setLocalDescription(offer));`,
            `} catch {}`,
            `window.open("${origin}/popup"); location.href = "${origin}/navigate";</script>`,
          ].join(""),
        });
      }).pipe(Effect.provide(layerHtmlRender(executable)));
      expect(requests).toEqual([]);
      expect(datagrams).toEqual([]);
      expect(preview.consoleMessages.map((message) => message.text).join(" ")).toContain(
        "html_preview has no network",
      );
    }),
  );

  it.effect("reads HTML files and inlines images from paths with spaces and file:/// URIs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-spaces");
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-spaces-" });
      const spacedDir = path.join(root, "John Doe");
      yield* fileSystem.makeDirectory(spacedDir, { recursive: true });
      const png = path.join(spacedDir, "my chart.png");
      const page = path.join(spacedDir, "my report.html");
      yield* fileSystem.writeFile(png, PNG_BYTES);
      const pngFileUrl = NodeURL.pathToFileURL(png).href;
      const pageFileUrl = NodeURL.pathToFileURL(page).href;
      const html = `<!doctype html><html><head><style>.a{background:url(${png})}</style></head><body><img src="${pngFileUrl}"></body></html>`;
      yield* fileSystem.writeFileString(page, html);

      const expectedDataUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const longUnicodePage = path.join(spacedDir, `${"中".repeat(40)}.html`);
      yield* fileSystem.writeFileString(longUnicodePage, html);
      for (const pageRef of [page, pageFileUrl, NodeURL.pathToFileURL(longUnicodePage).href]) {
        const published = yield* htmlRender.publish({
          localImages: true,
          vm: false,
          threadId,
          path: pageRef,
          title: "Spaced Report",
          height: 300,
        });
        const storedPath = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: published.attachmentId,
        });
        expect(storedPath).not.toBeNull();
        const storedHtml = yield* fileSystem.readFileString(storedPath!);
        expect(storedHtml).toContain(`background:url(${expectedDataUri})`);
        expect(storedHtml).toContain(`<img src="${expectedDataUri}">`);
      }

      const uncHtml = `<img src="file:///\\server/share/a.png">`;
      expect(yield* htmlRender.prepare(uncHtml, true)).toContain(uncHtml);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("decodes a file:/// image URL before trying its literal path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const spaced = path.join(directory, "a b.png");
      const GIF_BYTES = new TextEncoder().encode("GIF89a");
      yield* fileSystem.writeFile(spaced, PNG_BYTES);
      yield* fileSystem.writeFile(path.join(directory, "a%20b.png"), GIF_BYTES);

      const prepared = yield* htmlRender.prepare(
        `<img src="${NodeURL.pathToFileURL(spaced).href}">`,
        true,
      );
      expect(prepared).toContain(`<img src="data:image/png;base64,${Base64.encode(PNG_BYTES)}">`);
    }).pipe(Effect.provide(layerTest)),
  );

  // Chrome ignores a flag it no longer knows, and the flags cover for each other above.
  it.live("each no-network flag still works by itself", (ctx) =>
    Effect.gen(function* () {
      const executablePath = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executablePath) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      let requests = 0;
      let datagrams = 0;
      const http = NodeHttp.createServer((_, response) => {
        requests++;
        response.end();
      });
      const udp = NodeDgram.createSocket("udp4").on("message", () => datagrams++);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          http.close();
          udp.close();
        }),
      );
      yield* Effect.promise(() => new Promise<void>((done) => http.listen(0, "127.0.0.1", done)));
      yield* Effect.promise(() => new Promise<void>((done) => udp.bind(0, "127.0.0.1", done)));
      const address = http.address();
      const port = typeof address === "object" && address ? address.port : 0;
      // Resolves to the first WebRTC candidate, or to null when there is none.
      const script = `(async () => {
        await fetch("http://localhost:${port}/", { mode: "no-cors" }).catch(() => {});
        const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.address().port}" }] });
        peer.createDataChannel("x");
        const first = new Promise((done) => { peer.onicecandidate = (event) => done(event.candidate?.candidate ?? null); });
        await peer.setLocalDescription(await peer.createOffer());
        return first;
      })()`;
      const run = (flags: ReadonlyArray<string>, sendsStun = false) =>
        Effect.promise(async () => {
          requests = datagrams = 0;
          const stun = sendsStun && new Promise((done) => udp.once("message", done));
          const args = NO_NETWORK_ARGS.filter((arg) => flags.some((flag) => arg.startsWith(flag)));
          expect(args).toHaveLength(flags.length);
          const browser = await chromium.launch({ executablePath, args });
          const candidate = await (await browser.newPage()).evaluate<string | null>(script);
          await stun;
          await browser.close();
          return { requests, datagrams, candidate };
        });
      expect(yield* run([], true)).toMatchObject({
        requests: 1,
        candidate: expect.stringContaining(".local "),
      });
      expect(yield* run(["--host-resolver-rules"])).toMatchObject({ requests: 0 });
      expect(yield* run(["--proxy-server", "--proxy-bypass-list"])).toMatchObject({ requests: 0 });
      expect(yield* run(["--force-webrtc-ip-handling-policy"])).toMatchObject({
        datagrams: 0,
        candidate: null,
      });
      expect((yield* run(["--disable-features"])).candidate).toMatch(/^candidate:(?!.*\.local )/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
