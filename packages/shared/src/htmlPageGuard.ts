/**
 * What protects a page: it refuses `javascript:` addresses, which only a policy named `default` can
 * let through, in the page and its frames (docs/internals/05_remote.md). It calls nothing the page
 * can replace later.
 */
const PROTECT = String.raw`function protect() {
  const { apply } = Reflect, { startsWith } = String.prototype;
  const sinks = { __proto__: null, "eval": 1, "Function": 1, "Window setTimeout": 1, "Window setInterval": 1,
    "HTMLScriptElement text": 1, "HTMLScriptElement textContent": 1, "HTMLScriptElement innerText": 1,
    "SVGScriptElement text": 1 };
  trustedTypes.createPolicy("default", {
    createHTML: (text) => text,
    createScriptURL: (text) => text,
    createScript: (text, type, sink) => sinks[sink] || apply(startsWith, sink, ["Element on"]) ? text : null,
  });
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = "require-trusted-types-for 'script'; trusted-types page 'allow-duplicates'";
  document.head.append(meta);
  meta.remove();
}`;

/**
 * Protects nothing: it keeps the code of a protected page's frames and workers going, which can't
 * have a `default` policy. It goes before their code and passes strings through the policy `page`,
 * which can't approve an address. What it misses stays refused.
 */
const COMPATIBILITY = String.raw`function compatibility() {
  const T = globalThis.trustedTypes, page = globalThis.document;
  const { apply, construct } = Reflect;
  const same = (value) => value;
  const all = { createHTML: same, createScript: same, createScriptURL: same };
  const createPolicy = T.createPolicy.bind(T);
  T.createPolicy = (name, rules) => createPolicy("page", rules);

  const setter = (owner, name, change) => {
    const target = globalThis[owner]?.prototype;
    const property = target && Object.getOwnPropertyDescriptor(target, name);
    if (!property) return;
    const set = function (value) { property.set.call(this, change(value === null ? "" : value)); };
    Object.defineProperty(target, name, { ...property, set });
  };
  const method = (target, name, change) => {
    const original = target?.[name];
    if (original) target[name] = function (...args) { return apply(original, this, change(args, this)); };
  };
  const workers = (change) => {
    for (const name of ["Worker", "SharedWorker"]) {
      if (!globalThis[name]) continue;
      globalThis[name] = new Proxy(globalThis[name], {
        construct: (target, [url, ...rest], made) => construct(target, [change(String(url)), ...rest], made),
      });
    }
  };

  const passStrings = () => {
    const policy = createPolicy("page", all);
    const html = (text) => policy.createHTML(text);
    const script = (text) => policy.createScript(text);
    const scriptUrl = (text) => policy.createScriptURL(text);
    if (page) {
      for (const owner of ["Element", "ShadowRoot"]) setter(owner, "innerHTML", html);
      setter("Element", "outerHTML", html);
      setter("HTMLIFrameElement", "srcdoc", html);
      setter("HTMLScriptElement", "src", scriptUrl);
      for (const name of ["text", "textContent", "innerText"]) setter("HTMLScriptElement", name, script);
      const first = ([text, ...rest]) => [html(text), ...rest];
      method(Element.prototype, "setHTMLUnsafe", first);
      method(ShadowRoot.prototype, "setHTMLUnsafe", first);
      method(Range.prototype, "createContextualFragment", first);
      method(DOMParser.prototype, "parseFromString", first);
      method(Element.prototype, "insertAdjacentHTML", ([where, text]) => [where, html(text)]);
      for (const name of ["write", "writeln"]) method(Document.prototype, name, (parts) => [html(parts.join(""))]);
      const types = { TrustedHTML: html, TrustedScript: script, TrustedScriptURL: scriptUrl };
      method(Element.prototype, "setAttribute", ([name, value], element) => {
        const type = T.getAttributeType(element.localName, String(name).toLowerCase(), element.namespaceURI);
        return [name, (types[type] ?? same)(value)];
      });
    }
    for (const name of ["setTimeout", "setInterval"]) {
      method(globalThis, name, ([code, ...rest]) => [typeof code === "string" ? script(code) : code, ...rest]);
    }
    method(globalThis, "importScripts", (urls) => urls.map(scriptUrl));
    const run = globalThis.eval;
    const compile = (args) =>
      run(script("(function anonymous(" + args.slice(0, -1) + "\n) {\n" + (args.at(-1) ?? "") + "\n})"));
    globalThis.eval = (code) => (typeof code === "string" ? run(script(code)) : code);
    globalThis.Function = Function.prototype.constructor = new Proxy(Function, {
      apply: (target, self, args) => compile(args),
      construct: (target, args) => compile(args),
    });
    workers(scriptUrl);
  };
  let passed = T.defaultPolicy !== null;
  // A worker has no addresses to refuse. Most aren't allowed this either.
  if (!passed && !page) try { createPolicy("default", all); passed = true; } catch {}
  if (!passed) passStrings();

  const code = "(" + compatibility + ")();", tag = "<script>" + code + "<\/script>";
  const blobs = new Map(), { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (blob) => {
    const url = createObjectURL.call(URL, blob);
    if (blob instanceof Blob) blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    blobs.delete(String(url));
    revokeObjectURL.call(URL, url);
  };
  const putBefore = (url, start) => {
    const blob = blobs.get(url);
    if (blob) return createObjectURL.call(URL, new Blob([start, blob], { type: blob.type }));
    const data = /^data:[^,]*?(;base64)?,/i.exec(url);
    if (!data) return url;
    const encoded = data[1] ? btoa(start.padEnd(Math.ceil(start.length / 3) * 3)) : encodeURIComponent(start);
    return data[0] + encoded + url.slice(data[0].length);
  };
  workers((url) => putBefore(url, code));
  if (!page) return;

  const done = new Set();
  const frame = {
    srcdoc: (text) => (String(text).startsWith(tag) ? text : tag + text),
    src: (value) => {
      const url = String(value);
      const html = blobs.get(url)?.type.startsWith("text/html") || /^data:text\/html\b/i.test(url);
      if (!html || done.has(url)) return value;
      const changed = putBefore(url, "<!doctype html>" + tag);
      done.add(changed);
      return changed;
    },
  };
  for (const name in frame) setter("HTMLIFrameElement", name, frame[name]);
  method(Element.prototype, "setAttribute", ([name, value], element) => {
    const key = String(name).toLowerCase();
    return [name, element.localName === "iframe" && Object.hasOwn(frame, key) ? frame[key](value) : value];
  });
  const written = (element) => {
    for (const name in frame) {
      const value = element.getAttribute(name);
      if (value !== null && frame[name](value) !== value) element[name] = value;
    }
  };
  new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (node.localName === "iframe") written(node);
        else node.querySelectorAll?.("iframe").forEach(written);
      }
    }
  }).observe(page, { childList: true, subtree: true });
  page.currentScript?.remove();
}`;

// Firefox and Safari have no `Connection-Allowlist` to keep. They are told by what only they have,
// so an engine this doesn't know gets the guard.
const GUARD = String.raw`if (self.trustedTypes && !("mozInnerScreenX" in self || "GestureEvent" in self)) {
  if (!trustedTypes.defaultPolicy) (${PROTECT})();
  (${COMPATIBILITY})();
}`;

export const HTML_PAGE_GUARD_SCRIPT = `<script>${GUARD.replace(/\n\s*/g, "\n")}</script>`;

// What a parser skips before the first tag, up to a doctype: a script ahead of that would change
// how the page is laid out. One this doesn't recognize goes after the script instead.
const BEFORE_FIRST_TAG =
  /^(?:\u00EF\u00BB\u00BF)?(?:[\t\n\f\r ]|<!--(?!-?>)(?:(?!--!?>)[\s\S])*--!?>)*<!doctype[^>]*>/i;

/** A page's first bytes with the guard before anything of the page's own. */
export function guardHtmlPage(start: Uint8Array, nextScript = ""): Uint8Array<ArrayBuffer> {
  const at =
    BEFORE_FIRST_TAG.exec(new TextDecoder("latin1").decode(start.subarray(0, 4096)))?.[0].length ??
    0;
  const script = new TextEncoder().encode(HTML_PAGE_GUARD_SCRIPT + nextScript);
  const page = new Uint8Array(start.byteLength + script.byteLength);
  page.set(start.subarray(0, at));
  page.set(script, at);
  page.set(start.subarray(at), at + script.byteLength);
  return page;
}
