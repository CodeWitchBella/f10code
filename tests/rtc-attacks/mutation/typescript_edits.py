"""Mutations of the client, Node and the Service Worker: name -> [(file, old, new)]. table.py prefixes each name with "ts-"."""

SIG = "packages/shared/src/rtc/protocol.ts"
DIAL = "packages/client-runtime/src/rtc/dialer.ts"
SDP = "packages/shared/src/rtc/sdp.ts"
HTTP = "apps/server/src/rtc/RtcHttpServer.ts"
FR = "packages/shared/src/rtc/httpChannelFrames.ts"
NT = "packages/shared/src/rtc/ntfyMailbox.ts"
CON = "packages/contracts/src/rtc.ts"
SW = "apps/web/public/f10-sw.js"
TUN = "apps/server/src/preview/PreviewTunnel.ts"

M = {
  "sig-client": [(SIG, '  if (typ !== "pair-offer") {\n    if (input.signer === undefined) return yield* new RtcMessageError({ reason: "kid" });\n    yield* verify(input.signer);',
                       '  if (typ === "offer") {\n    if (input.signer === undefined) return yield* new RtcMessageError({ reason: "kid" });\n    yield* verify(input.signer);')],
  "re": [(DIAL, 'if (payload.re !== nonce) return yield* new RtcMessageError({ reason: "replay" });',
                'if (false) return yield* new RtcMessageError({ reason: "replay" });')],
  "envelope": [(SIG, 'if (payload.typ !== typ || payload.env !== environmentId) {', 'if (false) {')],
  "line": [(NT, 'const MAX_LINE_CHARS = 16 * 1024;', 'const MAX_LINE_CHARS = 1e12;')],
  "cert": [(DIAL, '  if (!live.every((value) => signed.includes(value))) {', '  if (false) {')],
  "cand-cap": [(SDP, 'export const RTC_MAX_REMOTE_CANDIDATES = 12;', 'export const RTC_MAX_REMOTE_CANDIDATES = 1000;')],
  "stun-local": [(CON, '  return isLocalOnlyHost(host) ? "local" : undefined;', '  return undefined;')],
  "redial": [(DIAL, '    if (answered !== offered) {\n      answer = yield* attempt(answered);', '    if (false) {\n      answer = yield* attempt(answered);')],
  "allow-oauth": [(HTTP, 'const ALLOWED_PREFIXES = [\n', 'const ALLOWED_PREFIXES = [\n  "/oauth/",\n  "/api/auth/",\n')],
  "blocked": [(HTTP, 'const BLOCKED_PATHS = new Set(["/api/voice/cloud/openrouter/callback"]);', 'const BLOCKED_PATHS = new Set<string>([]);')],
  "slash": [(HTTP, '  if (pathname.includes("//") || /%(2f|5c)/i.test(pathname)) return false;\n', '')],
  "norm": [(HTTP, '  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);\n  path = path.toLowerCase();\n', '')],
  "origin": [(HTTP, '  if (url.origin !== CHANNEL_ORIGIN || !isChannelRoute(url.pathname, guest)) return undefined;', '  if (!isChannelRoute(url.pathname, guest)) return undefined;')],
  "hdr": [(HTTP, 'const FORWARDED_HEADERS = new Set([\n', 'const FORWARDED_HEADERS = new Set([\n  "authorization",\n  "cookie",\n  "dpop",\n  "x-forwarded-for",\n  "forwarded",\n  "x-real-ip",\n')],
  "hdr-upgrade": [(HTTP, 'const FORWARDED_HEADERS = new Set([\n', 'const FORWARDED_HEADERS = new Set([\n  "upgrade",\n  "connection",\n  "sec-websocket-key",\n  "sec-websocket-version",\n')],
  "resphdr": [(HTTP, 'const DROPPED_RESPONSE_HEADERS = new Set([\n  "set-cookie",\n  "connection",\n  "keep-alive",\n  "transfer-encoding",\n  "upgrade",\n]);', 'const DROPPED_RESPONSE_HEADERS = new Set<string>([]);')],
  "tunnel-self": [(TUN, '  const ownPort =\n    port === arrivedOn ||', '  const ownPort =\n    false && port === arrivedOn &&')],
  "c1-text": [(HTTP, '    if (!(data instanceof ArrayBuffer)) return this.close();', '    if (!(data instanceof ArrayBuffer)) return;')],
  "frame-undefined": [(HTTP, '    if (frame === undefined || frame.type === "res") return this.close();', '    if (frame === undefined) return;\n    if (frame.type === "res") return this.close();')],
  "c3-lastid": [(HTTP, '      if (frame.stream <= this.lastId) return this.close();\n', '')],
  "c4-res": [(HTTP, '    if (frame === undefined || frame.type === "res") return this.close();', '    if (frame === undefined) return this.close();')],
  "c5-unopened": [(HTTP, '      if (frame.stream > this.lastId) this.close();\n      return;', '      return;')],
  "c6-maxframe": [(FR, '  if (bytes.byteLength > MAX_FRAME_BYTES) return undefined;\n', '')],
  "c7-method": [(CON, '  m: Schema.String.check(Schema.isPattern(/^[A-Z]{1,16}$/)),', '  m: Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,16}$/)),')],
  "c8-head": [(FR, '      if (payload.byteLength > MAX_REQUEST_HEAD_BYTES) return undefined;\n', '')],
  "c9-credit": [(HTTP, '    if (stream.clientEnded || data.byteLength > stream.inboundCredit) {', '    if (stream.clientEnded) {')],
  "c10-after-end": [(HTTP, '    if (stream.clientEnded || data.byteLength > stream.inboundCredit) {', '    if (data.byteLength > stream.inboundCredit) {')],
  "c11-length": [(HTTP, '      if (stream.contentLength !== undefined && stream.received > stream.contentLength) {\n        return this.resetStream(stream, "protocol");\n      }\n', ''),
                 (HTTP, '      if (stream.received !== stream.contentLength) return this.resetStream(stream, "protocol");\n', '')],
  "d1-streams": [(FR, 'export const MAX_OPEN_STREAMS = 128;', 'export const MAX_OPEN_STREAMS = 100000;')],
  "d2-leak": [(HTTP, '    stream.reset = true;\n    this.streams.delete(stream.id);\n', '    stream.reset = true;\n')],
  "d3-sendcredit": [(HTTP, '    if (!stream.queued && stream.outbox.length > 0 && stream.sendCredit > 0 && !stream.ended) {', '    if (!stream.queued && stream.outbox.length > 0 && !stream.ended) {'),
                    (HTTP, '        const room = Math.min(stream.sendCredit, MAX_DATA_BYTES) - (ws ? 1 : 0);', '        const room = MAX_DATA_BYTES - (ws ? 1 : 0);')],
  "d4-stall": [(HTTP, 'const STALL_TIMEOUT = Duration.seconds(60);', 'const STALL_TIMEOUT = Duration.seconds(600);')],
  "d5-wsmsg": [(FR, 'export const MAX_WS_MESSAGE_BYTES = 1024 * 1024;', 'export const MAX_WS_MESSAGE_BYTES = 64 * 1024 * 1024;')],
  "grant": [(HTTP, '    if (Option.isNone(grant.value)) {\n      return yield* writeResponse(stream, head.m, unauthorized);\n    }\n    const current = { ...session, ...grant.value };',
                   '    const current = Option.isNone(grant.value) ? session : { ...session, ...grant.value };')],
  "sw-method": [(SW, '  if (navigation && !retryable) return plain(405, "Method Not Allowed");\n', '')],
  "sw-referrer": [(SW, '  if (navigation && (fromAnotherSite(event.request) || !NAVIGABLE_PATH.test(rest.slice(slash)))) {',
                       '  if (navigation && (false || !NAVIGABLE_PATH.test(rest.slice(slash)))) {')],
  "sw-path": [(SW, 'const NAVIGABLE_PATH = /^\\/api\\/(?:assets\\/|preview-stream\\/download$)/;', 'const NAVIGABLE_PATH = /^\\//;')],
  "sw-csp": [(SW, '''    const ours = "sandbox; frame-ancestors 'self'";''', '''    const ours = "";''')],
  "sw-all": [(SW, '  if (navigation && !retryable) return plain(405, "Method Not Allowed");\n', ''),
             (SW, '  if (navigation && (fromAnotherSite(event.request) || !NAVIGABLE_PATH.test(rest.slice(slash)))) {',
                  '  if (navigation && false) {')],
  "link-kh": [("packages/shared/src/rtc/pairingLink.ts", '  if (params.has("kh") || FRAGMENT_KEYS', '  if (FRAGMENT_KEYS')],
  "allow-all": [(HTTP, 'const ALLOWED_PREFIXES = [\n', 'const ALLOWED_PREFIXES = [\n  "/",\n')],
  "static-channel": [("apps/server/src/http.ts", '      (channel && !isEpubReaderPath(url.value.pathname))', '      (false && !isEpubReaderPath(url.value.pathname))'),
                      ("apps/server/src/http.ts", '    if (!opened && channel) return HttpServerResponse.text("Not Found", { status: 404 });', '    if (false) return HttpServerResponse.text("Not Found", { status: 404 });')],
}
