// The page's half of public/f10-sw.js: the worker can't hold an RTC channel, so it hands each
// browser load under /__f10/env/<id>/ to a window that has one, and this runs it on the executor.
// First-party requests don't come here: they call the route's RtcHttpLink directly.
import type { EnvironmentId } from "@t3tools/contracts";
import { RtcHttpBridge, type RtcHttpExecutor } from "@t3tools/client-runtime/rtc";
import { RTC_ENV_HTTP_PATH_PREFIX } from "@t3tools/shared/devProxy";
import * as Layer from "effect/Layer";

/** Must equal PROTOCOL in public/f10-sw.js; an older worker then answers 503 until replaced. */
const PROTOCOL = 1;
const SCRIPT_URL = "/f10-sw.js";
const ANSWER_TIMEOUT_MS = 5_000;
/** Firefox ends a worker's response streams about 30 s after the worker's last event. */
const KEEPALIVE_INTERVAL_MS = 10_000;

type WorkerMessage = {
  readonly f10: "sw";
  readonly protocol: number;
  readonly type: "probe" | "request";
  readonly environmentId: EnvironmentId;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: ReadonlyArray<[string, string]>;
  readonly hasBody?: boolean;
};

const executors = new Map<EnvironmentId, RtcHttpExecutor>();
const readyListeners = new Map<EnvironmentId, (ready: boolean) => void>();
let prepared: Promise<boolean> | undefined;
let preparing = false;
let inFlight = 0;
let keepalive: ReturnType<typeof setInterval> | undefined;

const isWorkerMessage = (data: unknown): data is WorkerMessage =>
  typeof data === "object" && data !== null && (data as { f10?: unknown }).f10 === "sw";

const withTimeout = <A>(promise: Promise<A>, fallback: A) =>
  Promise.race([
    promise,
    new Promise<A>((resolve) => {
      setTimeout(() => resolve(fallback), ANSWER_TIMEOUT_MS);
    }),
  ]);

/** The worker's protocol version, or undefined when it doesn't answer. */
const ask = (worker: ServiceWorker | null | undefined, type: "ping" | "claim") => {
  if (!worker) return Promise.resolve(undefined);
  const { port1, port2 } = new MessageChannel();
  const answer = new Promise<number | undefined>((resolve) => {
    port1.onmessage = (event: MessageEvent<{ readonly protocol?: number }>) => {
      port1.close();
      resolve(event.data.protocol);
    };
  });
  worker.postMessage({ f10: "sw", type }, [port2]);
  return withTimeout(answer, undefined);
};

const controllerChange = (container: ServiceWorkerContainer) =>
  withTimeout(
    new Promise<void>((resolve) =>
      container.addEventListener("controllerchange", () => resolve(), { once: true }),
    ),
    undefined,
  );

/**
 * Registers the worker and confirms it controls this page and speaks this protocol. A hard reload
 * leaves the page uncontrolled, so the worker is asked to claim it first.
 */
async function prepare(): Promise<boolean> {
  const container = navigator.serviceWorker as ServiceWorkerContainer | undefined;
  if (container === undefined) return false;
  container.addEventListener("message", onWorkerMessage);
  container.addEventListener("controllerchange", onControllerChange);
  container.startMessages();
  const registration = await container.register(SCRIPT_URL, {
    scope: "/",
    updateViaCache: "none",
  });
  await container.ready;
  if (container.controller === null) {
    const claimed = controllerChange(container);
    await ask(registration.active, "claim");
    if (container.controller === null) await claimed;
  }
  if ((await ask(container.controller, "ping")) === PROTOCOL) return true;
  // An older worker from before an app update: fetch the new one, which takes over at once.
  const replaced = controllerChange(container);
  await registration.update();
  await replaced;
  return (await ask(container.controller, "ping")) === PROTOCOL;
}

const ensurePrepared = () => {
  if (prepared !== undefined) return prepared;
  preparing = true;
  prepared = prepare().then(
    (ready) => {
      preparing = false;
      if (!ready) prepared = undefined;
      return ready;
    },
    () => {
      preparing = false;
      prepared = undefined;
      return false;
    },
  );
  return prepared;
};

/** Another tab's app update installed a new worker here: loads are off until it answers. */
function onControllerChange() {
  if (preparing) return;
  prepared = undefined;
  for (const onReady of readyListeners.values()) onReady(false);
  void ensurePrepared().then((ready) => {
    for (const onReady of readyListeners.values()) onReady(ready);
  });
}

/**
 * Without an RTC environment the worker only costs a start per app load (where static routing
 * is missing), so the last removed pairing takes it down; the next pairing registers it again.
 */
export async function unregisterWorker() {
  const registration = await navigator.serviceWorker?.getRegistration("/");
  const scriptUrl = (registration?.active ?? registration?.waiting ?? registration?.installing)
    ?.scriptURL;
  if (registration === undefined || scriptUrl === undefined) return;
  if (new URL(scriptUrl).pathname !== SCRIPT_URL) return;
  prepared = undefined;
  await registration.unregister();
}

const trackInFlight = (delta: 1 | -1) => {
  inFlight += delta;
  if (inFlight === 1 && delta === 1) {
    keepalive = setInterval(() => {
      navigator.serviceWorker?.controller?.postMessage({ f10: "sw", type: "keepalive" });
    }, KEEPALIVE_INTERVAL_MS);
  } else if (inFlight === 0) {
    clearInterval(keepalive);
    keepalive = undefined;
  }
};

/** Runs one worker request: head, then a body chunk per "pull" so the reader paces the channel. */
function serve(message: WorkerMessage, port: MessagePort) {
  const executor = executors.get(message.environmentId);
  if (executor === undefined || message.protocol !== PROTOCOL || message.path === undefined) {
    port.postMessage({ type: "failed" });
    return;
  }
  trackInFlight(1);
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bodyWaiter:
    | ((data: { readonly type: string; readonly chunk?: ArrayBuffer }) => void)
    | undefined;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    port.close();
    trackInFlight(-1);
  };
  const fail = () => {
    port.postMessage({ type: "failed" });
    finish();
  };

  async function* requestBody() {
    for (;;) {
      const next = await new Promise<{ readonly type: string; readonly chunk?: ArrayBuffer }>(
        (resolve) => {
          bodyWaiter = resolve;
          port.postMessage({ type: "body-pull" });
        },
      );
      if (next.type === "body-end") return;
      if (next.type !== "body-chunk" || next.chunk === undefined) {
        throw new Error("The request body failed.");
      }
      yield new Uint8Array(next.chunk);
    }
  }

  const pull = () => {
    if (reader === undefined) return;
    reader.read().then(({ done, value }) => {
      if (done) {
        port.postMessage({ type: "end" });
        return finish();
      }
      // Channel frames view a larger buffer; transfer an exact copy.
      const chunk = value.slice().buffer;
      port.postMessage({ type: "chunk", chunk }, [chunk]);
    }, fail);
  };

  port.onmessage = (
    event: MessageEvent<{ readonly type: string; readonly chunk?: ArrayBuffer }>,
  ) => {
    const data = event.data;
    if (data.type === "pull") pull();
    else if (data.type === "cancel") {
      abort.abort();
      void reader?.cancel().catch(() => undefined);
      finish();
    } else if (data.type.startsWith("body-")) {
      const waiter = bodyWaiter;
      bodyWaiter = undefined;
      waiter?.(data);
    }
  };

  executor
    .request({
      method: message.method ?? "GET",
      path: message.path,
      headers: message.headers ?? [],
      body: message.hasBody === true ? requestBody() : undefined,
      signal: abort.signal,
    })
    .then((response) => {
      if (finished) return void response.body?.cancel().catch(() => undefined);
      port.postMessage({ type: "head", status: response.status, headers: [...response.headers] });
      if (response.body === null) return finish();
      reader = response.body.getReader();
    }, fail);
}

function onWorkerMessage(event: MessageEvent) {
  const data: unknown = event.data;
  const port = event.ports[0];
  if (!isWorkerMessage(data) || port === undefined) return;
  if (data.type === "probe") {
    const servedIds = [...executors].flatMap(([id, executor]) => (executor.closed() ? [] : [id]));
    port.postMessage({
      protocol: PROTOCOL,
      has: servedIds.includes(data.environmentId),
      environmentIds: servedIds,
    });
    port.close();
  } else if (data.type === "request") {
    serve(data, port);
  }
}

const bridge = RtcHttpBridge.of({
  baseUrl: (environmentId) =>
    new URL(
      `${RTC_ENV_HTTP_PATH_PREFIX}${encodeURIComponent(environmentId)}/`,
      window.location.href,
    ).toString(),
  attach: (environmentId, executor, onReady) => {
    executors.set(environmentId, executor);
    readyListeners.set(environmentId, onReady);
    void ensurePrepared().then((ready) => onReady(ready));
    return () => {
      if (executors.get(environmentId) !== executor) return;
      executors.delete(environmentId);
      readyListeners.delete(environmentId);
    };
  },
});

/** Where the page can't run a Service Worker (insecure origin, disabled), HTTP stays off. */
export const layer = Layer.succeed(RtcHttpBridge, bridge);
