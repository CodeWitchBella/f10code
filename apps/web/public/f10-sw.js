// F10 Code's Service Worker: serves an environment's HTTP under /__f10/env/<id>/ over an RTC
// "http" channel, which only a page can hold. Each request goes to a window that has the channel
// (apps/web/src/rtc/serviceWorkerBridge.ts runs it); everything else passes through untouched.
// Page and worker speak PROTOCOL; an old worker answers a newer page 503 until it is replaced.
const PROTOCOL = 1;
const PREFIX = "/__f10/env/";
const PROBE_TIMEOUT_MS = 3000;
const CHUNK_BYTES = 64 * 1024;
const DOCUMENT_DESTINATIONS = new Set(["document", "iframe", "frame", "embed", "object"]);

self.addEventListener("install", () => self.skipWaiting());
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

async function respond(event, url) {
  const rest = url.pathname.slice(PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return plain(404, "Not Found");
  let environmentId;
  try {
    environmentId = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return plain(404, "Not Found");
  }
  const client = await pickClient(event.clientId, environmentId);
  if (client === undefined) return plain(503, "No open connection to this environment.");
  try {
    return await forward(event.request, client, environmentId, `${rest.slice(slash)}${url.search}`);
  } catch {
    return plain(502, "The request to the environment failed.");
  }
}

/** Asks the requesting window first, then every other window; the first with a channel serves. */
async function pickClient(clientId, environmentId) {
  const windows = await self.clients.matchAll({ type: "window" });
  const ordered = [
    ...windows.filter((candidate) => candidate.id === clientId),
    ...windows.filter((candidate) => candidate.id !== clientId),
  ];
  if (ordered.length === 0) return undefined;
  return new Promise((resolve) => {
    let unanswered = ordered.length;
    const timer = setTimeout(() => resolve(undefined), PROBE_TIMEOUT_MS);
    for (const candidate of ordered) {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = (event) => {
        port1.close();
        unanswered -= 1;
        if (event.data?.protocol === PROTOCOL && event.data.has === true) {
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
async function forward(request, client, environmentId, path) {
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
    },
    [port2],
  );
  const answer = await head;
  const headers = new Headers(answer.headers);
  // The env's content is same-origin with the app under this prefix: it must never run as the app,
  // set the app's cookies, or widen this worker's scope.
  headers.delete("set-cookie");
  headers.delete("set-cookie2");
  headers.delete("service-worker-allowed");
  if (request.mode === "navigate" || DOCUMENT_DESTINATIONS.has(request.destination)) {
    const policy = headers.get("content-security-policy");
    headers.set("content-security-policy", policy ? `${policy}, sandbox` : "sandbox");
  }
  const status = answer.status >= 200 && answer.status <= 599 ? answer.status : 502;
  const nullBody = request.method === "HEAD" || [204, 205, 304].includes(status);
  if (nullBody) {
    port1.postMessage({ type: "cancel" });
    port1.close();
    return new Response(null, { status, headers });
  }
  const stream = new ReadableStream(
    {
      pull: async (controller) => {
        const next = await new Promise((resolve, reject) => {
          if (failure !== undefined) return reject(failure);
          onChunk = { resolve, reject };
          port1.postMessage({ type: "pull" });
        });
        onChunk = undefined;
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
