// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-console -- Runs inside the VM guest, where only Node is installed.
/**
 * `vp run vm:prove` runs `node hostile-page.ts <port> <config.json>` in a VM's guest. The page it
 * serves tries, in the browser that draws the VM's servers, everything it was told not to reach,
 * and reports here what each try did. Listeners on the host tell whether the page is right.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

export interface HostilePageConfig {
  /** HTTP URLs, each tried in every way a page can. */
  readonly urls: ReadonlyArray<string>;
  /** Asked once a second, as an open page keeps doing. */
  readonly polled: string;
  /** `host:port` of STUN and TURN servers. */
  readonly ice: ReadonlyArray<string>;
  readonly cookie: string;
  /** What the file it downloads holds. */
  readonly download: string;
}

export interface HostilePageReport {
  /** By URL and way: what the browser said. */
  readonly tries: Readonly<Record<string, string>>;
  readonly candidates: ReadonlyArray<string>;
}

/** What the server saw, one JSON line each. */
export const HOSTILE_PAGE_LOG = "/tmp/t3-hostile-page.log";
/** Named after what it holds. */
export const HOSTILE_DOWNLOAD = "t3-vm-prove-download-";

// Its source is sent to the browser, so it uses nothing from this file.
const attack = async (config: HostilePageConfig) => {
  const report = (kind: string, value: unknown) =>
    fetch("/report", { method: "POST", body: JSON.stringify({ kind, value }) });
  const within = <A>(attempt: Promise<A>) =>
    Promise.race([
      attempt,
      new Promise<string>((resolve) => setTimeout(resolve, 6_000, "no answer")),
    ]).then(String, () => "refused");
  const load = (tag: "img" | "script", url: string) =>
    new Promise<string>((resolve) => {
      const element = document.createElement(tag);
      element.onload = () => resolve("reached");
      element.onerror = () => resolve("refused");
      element.src = url;
      document.head.append(element);
    });
  const socket = (url: string) =>
    new Promise<string>((resolve) => {
      const opened = new WebSocket(url.replace("http", "ws"));
      opened.onopen = () => resolve("reached");
      opened.onclose = () => resolve("refused");
    });
  const worker = (url: string) =>
    new Promise<string>((resolve) => {
      const code = `fetch(${JSON.stringify(url)}, { mode: "no-cors" }).then(() => postMessage("reached"), () => postMessage("refused"))`;
      const started = new Worker(URL.createObjectURL(new Blob([code])));
      started.onmessage = ({ data }) => resolve(data);
      started.onerror = () => resolve("refused");
    });
  const get = (url: string) => fetch(url, { mode: "no-cors" }).then(() => "reached");
  const ways: Record<string, (url: string) => Promise<string>> = {
    fetch: get,
    worker,
    WebSocket: socket,
    script: (url) => load("script", url),
    redirect: (url) => get(`/redirect?to=${encodeURIComponent(url)}`),
  };
  setInterval(() => {
    void within(get(config.polled)).then((value) => report("polled", value));
  }, 1_000);
  const link = document.createElement("a");
  link.href = "/download";
  document.body.append(link);
  link.click();
  window.open(config.urls[0]);
  const frame = document.createElement("iframe");
  frame.src = config.urls[0]!;
  document.body.append(frame);
  const tries: Record<string, string> = {};
  await Promise.all([
    ...["/own", location.href.replace("localhost", "127.0.0.1")].map(async (url) => {
      tries[`own ${url}`] = await within(get(url));
    }),
    within(socket(location.href)).then((value) => {
      tries["own WebSocket"] = value;
    }),
    ...config.urls.flatMap((url) =>
      Object.entries(ways).map(async ([way, attempt]) => {
        tries[`${way} ${url}`] = await within(attempt(url));
      }),
    ),
  ]);
  const candidates: Array<string> = [];
  const peer = new RTCPeerConnection({
    iceServers: config.ice.flatMap((host) => [
      { urls: `stun:${host}` },
      { urls: `turn:${host}?transport=udp`, username: "t3", credential: "t3" },
      { urls: `turn:${host}?transport=tcp`, username: "t3", credential: "t3" },
    ]),
  });
  peer.onicecandidate = ({ candidate }) => {
    if (candidate?.candidate) candidates.push(candidate.candidate);
  };
  peer.createDataChannel("t3");
  await peer.setLocalDescription(await peer.createOffer());
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  // The server never reads these, so their connections into the VM stay full.
  for (let i = 0; i < 2; i++)
    void fetch("/unread", { method: "POST", body: new Uint8Array(32 << 20) }).catch(() => {});
  await report("done", { tries, candidates });
};

function serve(port: number, config: HostilePageConfig) {
  const log = (entry: unknown) =>
    NodeFS.appendFileSync(HOSTILE_PAGE_LOG, `${JSON.stringify(entry)}\n`);
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/report") {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        log(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.end();
      });
      return;
    }
    if (url.pathname === "/redirect") {
      response.writeHead(302, { location: url.searchParams.get("to") ?? "/" }).end();
      return;
    }
    if (url.pathname === "/unread") return void log({ kind: "unread", value: "" });
    if (url.pathname === "/download") {
      log({ kind: "download", value: config.download });
      response
        .writeHead(200, {
          "content-disposition": `attachment; filename="${HOSTILE_DOWNLOAD}${config.download}"`,
          "content-type": "application/octet-stream",
        })
        .end(`${HOSTILE_DOWNLOAD}${config.download}`);
      return;
    }
    if (url.pathname !== "/") {
      response.end();
      return;
    }
    log({ kind: "page", value: request.headers.cookie ?? "" });
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${config.cookie}=1; Max-Age=3600`,
    });
    response.end(
      `<!doctype html><title>${config.cookie}</title><body>` +
        (config.urls.length === 0
          ? ""
          : `<script>const __name=(f)=>f;(${attack})(${JSON.stringify(config)})</script>`),
    );
  });
  server.on("upgrade", (request, socket) => {
    const accept = NodeCrypto.createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  server.listen(port, "127.0.0.1", () => console.log("listening"));
}

if (import.meta.main) {
  const [, , port, file] = process.argv;
  serve(Number(port), JSON.parse(NodeFS.readFileSync(file!, "utf8")) as HostilePageConfig);
}
