// F10 Code's Service Worker: serves an environment's HTTP under /__f10/env/<id>/ over an RTC
// "http" channel, which only a page can hold. Each request goes to a window that has the channel
// (apps/web/src/rtc/serviceWorkerBridge.ts runs it); everything else passes through untouched.
// Page and worker speak PROTOCOL; an old worker answers a newer page 503 until it is replaced.
const PROTOCOL = 2;
const PREFIX = "/__f10/env/";
/** Only a frozen or busy window stays silent; the registry below keeps probes rare. */
const PROBE_TIMEOUT_MS = 1500;
const HEAD_TIMEOUT_MS = 30_000;
const LIVENESS_MS = 2000;
const CHUNK_BYTES = 64 * 1024;
const DOCUMENT_DESTINATIONS = new Set(["document", "iframe", "frame", "embed", "object"]);
/**
 * The only paths the app opens in a tab or frame (assets, preview downloads); every other
 * navigation is refused. Matched on the raw path, as literal as the app writes it. The window's
 * NAVIGABLE_PATH in serviceWorkerBridge.ts must be the same (its browser test checks).
 */
const NAVIGABLE_PATH = /^\/api\/(?:assets\/|preview-stream\/download$)/;
/** clientId -> environment ids that window serves, as of its last probe answer. Lost on restart. */
const served = new Map();

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Static routing (Chromium 123+): the app's own loads skip this worker, so it never starts for
  // them. Elsewhere every load dispatches a fetch event that returns early.
  const routes = () =>
    event.addRoutes({
      condition: { not: { urlPattern: new URLPattern({ pathname: `${PREFIX}*` }) } },
      source: "network",
    });
  if (typeof event.addRoutes === "function" && typeof URLPattern === "function") {
    event.waitUntil(
      Promise.resolve()
        .then(routes)
        .catch(() => undefined),
    );
  }
});
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const data = event.data;
  if (typeof data !== "object" || data === null || data.f10 !== "sw") return;
  const port = event.ports[0];
  if (data.type === "ping") {
    port?.postMessage({ protocol: PROTOCOL });
  } else if (data.type === "claim") {
    // A hard reload leaves the page uncontrolled until the worker claims it again.
    event.waitUntil(self.clients.claim().then(() => port?.postMessage({ protocol: PROTOCOL })));
  }
  // "keepalive": receiving it is enough. Firefox ends a worker's streams ~30 s after its last event.
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return;
  event.respondWith(respond(event, url));
});

const plain = (status, text) =>
  new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

const isNavigation = (request) =>
  request.mode === "navigate" || DOCUMENT_DESTINATIONS.has(request.destination);

const fromAnotherSite = (request) => {
  try {
    return request.referrer !== "" && new URL(request.referrer).origin !== self.location.origin;
  } catch {
    return true;
  }
};

/** A guest link's thread is someone else's content, and its page needs nothing from here. */
async function fromGuestPage(event) {
  const client = await self.clients.get(event.clientId);
  return client !== undefined && /^\/guest\/?$/.test(new URL(client.url).pathname);
}

async function respond(event, url) {
  if (await fromGuestPage(event)) return plain(403, "Forbidden");
  const rest = url.pathname.slice(PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return plain(404, "Not Found");
  let environmentId;
  try {
    environmentId = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return plain(404, "Not Found");
  }
  const envPrefix = `${PREFIX}${rest.slice(0, slash)}/`;
  const path = `${rest.slice(slash)}${url.search}`;
  const retryable = event.request.method === "GET" || event.request.method === "HEAD";
  // Any site can navigate here (a form POST, a link, a frame), and the channel authorizes as this
  // device with no cookie to withhold: navigations only read what the app itself opens, from its pages.
  // A referrer can be stripped, so the method rule is what stops a cross-site POST.
  const navigation = isNavigation(event.request);
  if (navigation && !retryable) return plain(405, "Method Not Allowed");
  if (navigation && (fromAnotherSite(event.request) || !NAVIGABLE_PATH.test(rest.slice(slash)))) {
    return plain(403, "Forbidden");
  }
  let gone;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const client = await pickClient(event.clientId, environmentId, gone);
    if (client === undefined) return plain(503, "No open connection to this environment.");
    try {
      return await forward(event.request, client, environmentId, envPrefix, path, navigation);
    } catch (error) {
      // The serving window closed before answering: another window may hold a channel.
      if (error !== CLIENT_GONE || !retryable) break;
      gone = client.id;
    }
  }
  return plain(502, "The request to the environment failed.");
}

const CLIENT_GONE = new Error("The serving window went away.");

/**
 * Rejects with CLIENT_GONE if `client` disappears first: a MessagePort never reports that the page
 * holding its other end closed, navigated or crashed.
 */
function whileAlive(client, promise) {
  let timer;
  const gone = new Promise((_, reject) => {
    timer = setInterval(() => {
      void self.clients.get(client.id).then((current) => {
        if (current === undefined) reject(CLIENT_GONE);
      });
    }, LIVENESS_MS);
  });
  return Promise.race([promise, gone]).finally(() => clearInterval(timer));
}

/**
 * Asks the windows known to serve the environment, then every other window, requesting window
 * first; the first with a channel serves. Answers refresh the registry.
 */
async function pickClient(clientId, environmentId, exclude) {
  const windows = (await self.clients.matchAll({ type: "window" })).filter(
    (candidate) => candidate.id !== exclude,
  );
  const live = new Set(windows.map((candidate) => candidate.id));
  for (const id of served.keys()) if (!live.has(id)) served.delete(id);
  const ordered = [
    ...windows.filter((candidate) => candidate.id === clientId),
    ...windows.filter((candidate) => candidate.id !== clientId),
  ];
  const known = ordered.filter((candidate) => served.get(candidate.id)?.has(environmentId));
  const found = known.length > 0 ? await probe(known, environmentId) : undefined;
  if (found !== undefined) return found;
  const rest = ordered.filter((candidate) => !known.includes(candidate));
  return rest.length > 0 ? probe(rest, environmentId) : undefined;
}

function probe(candidates, environmentId) {
  return new Promise((resolve) => {
    let unanswered = candidates.length;
    const timer = setTimeout(() => resolve(undefined), PROBE_TIMEOUT_MS);
    for (const candidate of candidates) {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = (event) => {
        port1.close();
        unanswered -= 1;
        const answer = event.data;
        if (answer?.protocol === PROTOCOL && Array.isArray(answer.environmentIds)) {
          served.set(candidate.id, new Set(answer.environmentIds));
        }
        if (answer?.protocol === PROTOCOL && answer.has === true) {
          clearTimeout(timer);
          resolve(candidate);
        } else if (unanswered === 0) {
          clearTimeout(timer);
          resolve(undefined);
        }
      };
      candidate.postMessage({ f10: "sw", protocol: PROTOCOL, type: "probe", environmentId }, [
        port2,
      ]);
    }
  });
}

async function requestBody(request) {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  if (request.body) return request.body.getReader();
  // Firefox exposes no request body stream.
  const bytes = new Uint8Array(await request.arrayBuffer());
  let offset = 0;
  return {
    read: async () => {
      if (offset >= bytes.byteLength) return { done: true, value: undefined };
      const value = bytes.slice(offset, offset + CHUNK_BYTES);
      offset += value.byteLength;
      return { done: false, value };
    },
    cancel: async () => {},
  };
}

/**
 * One MessageChannel per request. The page sends the head, then one body chunk per "pull", so the
 * channel is read only as fast as the browser consumes the response (a paused video stops it).
 */
async function forward(request, client, environmentId, envPrefix, path, navigation) {
  const body = await requestBody(request);
  const { port1, port2 } = new MessageChannel();
  let onHead;
  let onChunk;
  let failure;
  const head = new Promise((resolve, reject) => {
    onHead = { resolve, reject };
  });
  port1.onmessage = async (event) => {
    const data = event.data;
    if (data.type === "head") onHead.resolve(data);
    else if (data.type === "failed") {
      // The page errors a short or broken body: the browser must not see it end normally.
      failure = new Error("The environment's response failed.");
      onHead.reject(failure);
      onChunk?.reject(failure);
    } else if (data.type === "chunk" || data.type === "end") onChunk?.resolve(data);
    else if (data.type === "body-pull") {
      try {
        const next = body === undefined ? { done: true } : await body.read();
        if (next.done) port1.postMessage({ type: "body-end" });
        else {
          const chunk = new Uint8Array(next.value).buffer;
          port1.postMessage({ type: "body-chunk", chunk }, [chunk]);
        }
      } catch {
        port1.postMessage({ type: "body-failed" });
      }
    }
  };
  const cancel = () => {
    port1.postMessage({ type: "cancel" });
    port1.close();
    void body?.cancel();
  };
  request.signal?.addEventListener("abort", cancel, { once: true });
  client.postMessage(
    {
      f10: "sw",
      protocol: PROTOCOL,
      type: "request",
      environmentId,
      method: request.method,
      path,
      headers: [...request.headers],
      hasBody: body !== undefined,
      navigation,
    },
    [port2],
  );
  const headTimeout = setTimeout(
    () => onHead.reject(new Error("No response head.")),
    HEAD_TIMEOUT_MS,
  );
  let answer;
  try {
    answer = await whileAlive(client, head).finally(() => clearTimeout(headTimeout));
  } catch (error) {
    cancel();
    throw error;
  }
  const headers = new Headers(answer.headers);
  // The env's content is same-origin with the app under this prefix: it must never run as the app.
  // The window already dropped cookie and scope headers (`envResponseHeaders`).
  // Only the app may frame it: elsewhere it could be clickjacked or shown as another site's page.
  if (navigation) {
    const policy = headers.get("content-security-policy");
    const ours = "sandbox; frame-ancestors 'self'";
    headers.set("content-security-policy", policy ? `${policy}, ${ours}` : ours);
  }
  const status = answer.status >= 200 && answer.status <= 599 ? answer.status : 502;
  // A redirect is followed under the app's origin: keep it only inside this environment's prefix.
  if (status >= 300 && status < 400 && status !== 304) {
    let target;
    try {
      target = new URL(headers.get("location") ?? "", request.url);
    } catch {}
    if (
      headers.get("location") === null ||
      target?.origin !== self.location.origin ||
      !target.pathname.startsWith(envPrefix)
    ) {
      cancel();
      return plain(502, "The environment redirected outside itself.");
    }
  }
  const nullBody = request.method === "HEAD" || [204, 205, 304].includes(status);
  if (nullBody) {
    port1.postMessage({ type: "cancel" });
    port1.close();
    return new Response(null, { status, headers });
  }
  const stream = new ReadableStream(
    {
      pull: async (controller) => {
        let next;
        try {
          next = await whileAlive(
            client,
            new Promise((resolve, reject) => {
              if (failure !== undefined) return reject(failure);
              onChunk = { resolve, reject };
              port1.postMessage({ type: "pull" });
            }),
          );
        } catch (error) {
          cancel();
          throw error;
        } finally {
          onChunk = undefined;
        }
        if (next.type === "end") {
          controller.close();
          port1.close();
        } else controller.enqueue(new Uint8Array(next.chunk));
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { status, headers });
}
