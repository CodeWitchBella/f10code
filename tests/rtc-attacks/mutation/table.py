"""Every mutation: exact edits plus the rows or Rust tests they aim at. run.py applies and runs them.
R = nix/f10-rtc-native/gateway/src, C = its core crate, T = TypeScript in the worktree."""

R, C = "rust:gateway/src/", "rust:core/src/"
SIG, DIAL = "ts:packages/shared/src/rtc/protocol.ts", "ts:packages/client-runtime/src/rtc/dialer.ts"

# name -> [(file, old, new, which occurrence or None = must be unique)]
E = {}
def e(name, *edits): E[name] = [(x + (None,))[:4] for x in edits]

CH = R + "signaling/checks.rs"; FR = R + "signaling/frames.rs"; OF = R + "run/offers.rs"
EL = R + "run/event_loop.rs"; ST = R + "store/mod.rs"; LK = R + "run/link.rs"; AO = R + "auth_ops.rs"
PE = R + "peers/peer.rs"; CA = R + "peers/candidates.rs"; LI = R + "signaling/limits.rs"
OC = R + "peers/offer_checks.rs"; NT = R + "signaling/ntfy.rs"; FE = R + "fence/"; CF = C + "config.rs"
VER = "    if !opened.verify(&sig) {\n        return Err(Reason::Signature);"
NOVER = "    if false {\n        return Err(Reason::Signature);"
KID = "    if offer.kid != kid(&sig) {"

# --- signaling checks (open_pair_offer comes first in checks.rs, then open_offer, then open_answer)
e("sig", (CH, VER, NOVER, 1)); e("sig-pair", (CH, VER, NOVER, 0))
e("kid-open", (CH, KID, "    if false {", 1)); e("kid-pair", (CH, KID, "    if false {", 0))
e("skew", (CH, "    iat.abs_diff(now_ms) <= MAX_SKEW_MS", "    let _ = (iat, now_ms);\n    true"))
e("envelope", (CH, "    if typ == want.as_str() && env == environment_id {", "    let _ = (typ, want, env, environment_id);\n    if true {"))
e("replay", (R + "signaling/replay.rs", "            .is_some_and(|entry| entry.expires_at >= now_ms)", "            .is_some_and(|_| false)"))
INFO = '        "{RTC_PROTOCOL}\\0{environment_id}\\0{}\\0{}",\n        typ.as_str(),\n        typ.direction()'
TINFO = "utf8.encode(`${RTC_PROTOCOL}\\0${environmentId}\\0${typ}\\0${DIRECTION[typ]}`);"
e("info-typ", (FR, INFO, '        "{RTC_PROTOCOL}\\0{environment_id}{}",\n        { let _ = typ; "" }'), (SIG, TINFO, "utf8.encode(`${RTC_PROTOCOL}\\0${environmentId}`);"))
e("info-env", (FR, INFO, '        "{RTC_PROTOCOL}\\0{}\\0{}",\n        { let _ = environment_id; typ.as_str() },\n        typ.direction()'), (SIG, TINFO, "utf8.encode(`${RTC_PROTOCOL}\\0${typ}\\0${DIRECTION[typ]}`);"))
e("psk", (FR, "    psk.map(|psk| Psk {\n        key: &psk.key[..],\n        id: psk.id,\n    })", "    let _ = psk;\n    None"),
         (SIG, "      : Effect.asSome(pairingPsk(pairingCode));", "      : Effect.succeedNone;"))
e("tag", (FR, "pub const FRAME_SEALED: u8 = 0x01;", "pub const FRAME_SEALED: u8 = 0x02;"), (SIG, "const FRAME_SEALED = 0x01;", "const FRAME_SEALED = 0x02;"))
# --- links and devices
e("link-unspent", (ST, "        if !is_guest {\n            self.revoke_link(link_id);\n        }\n", ""))
e("dup-keys", (ST, "            .any(|device| device.kid == device_kid)", "            .any(|_| false)"))
e("link-expiry", (ST, "    pub fn is_open(&self, now_ms: u64) -> bool {\n        self.expires_at > now_ms", "    pub fn is_open(&self, now_ms: u64) -> bool {\n        let _ = now_ms;\n        true"))
e("link-revoke", (ST, "        self.data.pairing_links.retain(|link| link.id != id);\n        before != self.data.pairing_links.len()", "        before != self.data.pairing_links.iter().filter(|link| link.id != id).count()"))
e("is-live", (ST, "        self.revoked_at.is_none() && self.expires_at > now_ms", "        self.expires_at > now_ms"))
e("mailbox-live", (ST, "        } else if device.is_live(now_ms) {\n            Some(MailboxKind::Device { session_id })", "        } else if true {\n            Some(MailboxKind::Device { session_id })"))
e("resume-live", (ST, "            .find(|device| device.session_id == session_id && device.is_live(now_ms))\n            .filter(|device| device.sig", "            .find(|device| device.session_id == session_id)\n            .filter(|device| device.sig"))
e("revoked-silent", (OF, "                    || !self.revoked_replies.available(&kid, guest.is_some(), wall)\n", "                    || true\n"))
e("bootstrap", (ST, "            .all(|device| matches!(device.subject, Subject::Desktop | Subject::Guest))", "            .all(|_| true)"))
e("openable", (EL, "        .live_device(session_id, wall)\n        .filter", "        .device(session_id)\n        .filter(|_| wall > 0)\n        .filter"))
e("noclose", (EL, "            .map(|(id, _)| *id)\n            .collect();\n        for id in ids {\n            self.close_peer(id, now);\n        }\n        if let Some(link) = self.link.as_mut() {\n            for session_id in known {",
                  "            .map(|(id, _)| *id)\n            .collect();\n        let _ = (ids, now);\n        if let Some(link) = self.link.as_mut() {\n            for session_id in known {"))
e("nohear", (EL, "            for session_id in known {\n                link.send(&ToNode::Revoked {", "            for session_id in known.into_iter().take(0) {\n                link.send(&ToNode::Revoked {"))
e("housekeeping", (EL, "        for id in ended {\n            self.close_peer(id, now);\n        }\n        let flush", "        let _ = ended;\n        let flush"))
e("revoke-deaf", (EL, "                self.narrowed(changed, &[session_id], now);", "                let _ = &session_id;\n                self.narrowed(changed, &[], now);"))
# --- limits and lifetimes
e("revoked-cap", (LI, "const REPLIES_PER_DEVICE: usize = 3;", "const REPLIES_PER_DEVICE: usize = 1000;"), (LI, "const REPLIES_OVERALL: usize = 30;", "const REPLIES_OVERALL: usize = 1000;"))
e("cap-session", (LI, "pub const MAX_PEERS_PER_SESSION: usize = 8;", "pub const MAX_PEERS_PER_SESSION: usize = 64;"))
e("cap-pending", (LI, "pub const MAX_PENDING_PEERS: usize = 16;", "pub const MAX_PENDING_PEERS: usize = 64;"))
e("connect-timeout", (PE, "pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);", "pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(120);"))
e("line", (NT, "                    if line.len() >= MAX_LINE {", "                    if line.len() >= usize::MAX - MAX_LINE {"))
e("no-retry", (NT, "                if !alive || stop.load(Ordering::Relaxed) {", "                if !alive || result.is_err() || stop.load(Ordering::Relaxed) {"))
e("foreign-topic", (NT, "                        if subscribed.contains(topic.as_str()) =>", "                        if !subscribed.is_empty() || !topic.is_empty() =>"))
e("logs", (OF, "        match self.offer(FrameSource::Ntfy, topic, frame, now) {", '        log(format!("frame on {topic}"));\n        match self.offer(FrameSource::Ntfy, topic, frame, now) {'))
# --- DTLS, SDP, candidates, STUN
BUILD = "    if config.dtls_version() != DtlsVersion::Dtls13 || !config.fingerprint_verification() {"
e("dtls-auto", (CF, "        .set_dtls_version(DtlsVersion::Dtls13)", "        .set_dtls_version(DtlsVersion::Auto)"), (CF, BUILD, "    if false {"))
e("dtls-fpr", (CF, "        .set_ice_lite(false)", "        .set_ice_lite(false)\n        .set_fingerprint_verification(false)"), (CF, BUILD, "    if false {"))
e("offer-fpr", (OC, "    if !sdp_checks::fingerprint_ok(sdp) {", "    if false {"))
e("offer-setup", (OC, '    if sdp_checks::setup(sdp) != Some("actpass") {', "    if false {"))
e("cand-cap", (CA, "pub const MAX_REMOTE_CANDIDATES: usize = 12;", "pub const MAX_REMOTE_CANDIDATES: usize = 1000;"))
e("cand-reach", (CA, "            Reach::Remote => !is_unreachable(ip),\n            Reach::Local => ip.is_loopback(),", "            Reach::Remote => true,\n            Reach::Local => ip.is_loopback(),"))
e("cand-kind", (CA, '    if *component != "1" || !transport.eq_ignore_ascii_case("udp") || *typ != "typ" {', '    let _ = component;\n    if *typ != "typ" {'))
e("cand-local", (CA, "            Reach::Local => ip.is_loopback(),", "            Reach::Local => true,"))
e("cand-bytes", (OF, "            Limit::Bytes(MAX_PAYLOAD_BYTES.saturating_sub(others)),", "            Limit::Bytes(usize::MAX.saturating_sub(others)),"))
e("gather-any", (R + "peers/sockets.rs", "            gather::usable_addresses(&interfaces, false)", "            interfaces.iter().map(|i| i.addr).collect()"))
e("stun-deadline", (C + "stun.rs", "pub const GATHER_DEADLINE: Duration = Duration::from_millis(1500);", "pub const GATHER_DEADLINE: Duration = Duration::from_millis(9000);"))
e("stun-server", (C + "stun.rs", "        if txn.socket != socket || txn.server != source {", "        if txn.socket != socket {"))
e("stun-id", (C + "stun.rs", "self.txns.iter().position(|t| t.id == id)", "self.txns.iter().position(|t| t.id == id || t.socket == socket)"))
e("stun-url", (R + "signaling/pairing_link.rs", "    is_local_only_host(host).then_some(StunProblem::Local)", "    let _ = is_local_only_host(host);\n    None"))
e("pairing-chan", (PE, "        let Some(chan) = chan.filter(|_| well_formed && !self.options.pairing) else {", "        let Some(chan) = chan.filter(|_| well_formed) else {"))
e("chan-label", (PE, "        let chan = Chan::from_label(label).filter(|c| !self.slots[c.index()].used);", "        let chan = Chan::from_label(label).or(Some(Chan::Auth)).filter(|c| !self.slots[c.index()].used);"))
e("pairing-kind", (R + "run/auth.rs", """        let Some(PeerKind::Session { session_id }) = self
            .peers
            .get(&id)
            .filter(|e| e.guest.is_none())
            .map(|e| &e.kind)
        else {
            return;
        };
        let session_id = session_id.clone();
        let incoming""", """        let session_id = match self.peers.get(&id).map(|e| &e.kind) {
            Some(PeerKind::Session { session_id }) => session_id.clone(),
            _ => String::new(),
        };
        let incoming"""))
# --- the link to Node
e("a1-types", (LK, "                return Err(Fault::GatewayType(kind));", "                return Ok(None);"))
e("a1-unknown", (LK, "            _ => return Err(Fault::UnknownType(kind)),", "            _ => return Ok(None),"))
e("a3-never", (LK, "            return Err(Fault::Channel(chan));", "            return Ok(true);"))
e("a3-toauth", (LK, "        Ok(self.open.contains(&chan))", "        Ok(true)"),
   (EL, "                let Some(&(id, kind)) = self.chans.get(&chan) else {\n                    return;\n                };",
        "                let any = self.peers.keys().next().map(|id| (*id, Chan::Auth));\n                let Some((id, kind)) = self.chans.get(&chan).copied().or(any) else {\n                    return;\n                };"))
e("a4-length", (LK, "            return Err(Fault::FrameLength);", "            return Ok(None);"))
e("a4-fault", (EL, "        if let Some(fault) = fault {\n            self.link_fault(fault, now);", "        if let Some(fault) = fault {\n            let _ = fault;"))
e("a5-keep", (ST, "            device.is_guest() || Some(device.session_id.as_str()) != keep\n", "            let _ = (device, keep);\n            true\n"))
e("a5-deaf", (EL, "                self.narrowed(revoked.changed, &revoked.sessions, now);", "                self.narrowed(revoked.changed, &[], now);", 0))
e("goodbye", (PE, "                inner.say_closed(events, stats);\n                return Err(CloseReason::RpcClosed);", "                return Err(CloseReason::RpcClosed);"))
# --- parent fd, admin socket, f10-auth
e("ls2-rate", (R + "signaling/local.rs", "        if self.recent.len() >= RATE_LIMIT {", "        if self.recent.len() >= 100 * RATE_LIMIT {"))
e("p11-ancestry", (R + "admin/server.rs", "            return Err(Refusal::InsideEnvironment);", "            return Ok(());"))
e("p1-need", (AO, "        if scopes::holds(&me.scopes, scope) {\n            Ok(())", "        if scopes::holds(&me.scopes, scope) || !scope.is_empty() {\n            Ok(())"))
e("p1-settings", (AO, "                .all(|scope| scopes::holds(&me.scopes, scope))", "                .all(|_| true)"))
e("p2-subset", (AO, "            if !scopes::is_subset(&normalized, &me.scopes) {", "            if false {"))
e("p4-caller", (AO, "    let Some(me) = ctx.state.live_device(caller, ctx.now_ms).cloned() else {", "    let Some(me) = ctx.state.device(caller).cloned() else {"))
e("p8-cap", (AO, "    if open_links(state, false, now_ms) >= MAX_OPEN_PAIRING_LINKS {", "    if open_links(state, false, now_ms) >= 100 * MAX_OPEN_PAIRING_LINKS {"))
# --- the fence
e("fence-udp", (FE + "pasta.rs", '        "-u",\n        "none",', '        "-u",\n        "auto",'))
e("fence-tcp", (FE + "pasta.rs", '        "-t",\n        "none",', '        "-t",\n        "auto",'))
e("fence-landlock", (FE + "mod.rs", "        landlock::restrict_self(self.ruleset)?;", "        landlock::restrict_self(None)?;"))
e("fence-state", (FE + "mod.rs", "namespaces::plan(&home, &[state], &outermost", "namespaces::plan(&home, &[], &outermost"))
e("fence-ro", (FE + "mod.rs", "&outermost(&read_only), resolv_bind);", "&outermost(&read_only[..0]), resolv_bind);"))
e("fence-caps", (FE + "mod.rs", "        landlock::drop_capabilities(self.bounding)?;", "        let _ = self.bounding;"))

e("ts-schema", (SIG, "yield* decodePayload[typ](json)", "yield* decodePayload[typ === \"answer\" && json.includes('\"typ\":\"pair-answer\"') ? \"pair-answer\" : typ](json)"))
# --- typescript_edits.py: a client-only or Node-only edit needs no Rust half
from typescript_edits import M
for k, edits in M.items(): E["ts-" + k] = [("ts:" + f, a, b, None) for f, a, b in edits]

e("sw-bridge", ("ts:apps/web/src/rtc/serviceWorkerBridge.ts", "    (message.navigation !== false &&", "    (message.navigation === undefined &&"))

SDP = "ts:packages/shared/src/rtc/sdp.ts"
e("ts-cand-kind", (SDP, '    component !== "1" ||\n    transport?.toLowerCase() !== "udp" ||\n', ""))
e("ts-cand-reach", (SDP, "  if (isUnreachable(address) && !(allowLoopback && isLoopback(address))) return undefined;", "  void allowLoopback;"))
NS = "ts:apps/server/src/gateway/GatewaySessions.ts"
e("ts-own-revoke", (NS, "      if (!endEntry(sessionId)) return false;\n      yield* PubSub", "      if (!sessions.has(sessionId)) return false;\n      yield* PubSub"))

e("ts-own-others", (NS, "filter((id) => id !== keep && endEntry(id));\n    yield* publish(ended);", "filter((id) => id !== keep);"))
e("ts-end-quiet", (NS, "Effect.suspend(() => (endEntry(sessionId) ? PubSub.publish(changed, sessionId) : Effect.void));", "Effect.sync(() => { endEntry(sessionId); });"))
RH = "ts:apps/server/src/rtc/RtcHttpServer.ts"
e("ts-channel-auth", ("ts:apps/server/src/auth/EnvironmentAuth.ts", "      channel === undefined ? authenticateCredential(request)", "      channel === undefined || request.headers.authorization !== undefined ? authenticateCredential(request)"))
e("ts-ws-by-header", (RH, "frame.head.ws === true, contentLength", '(frame.head.ws === true || frame.head.h.some(([n]) => n.toLowerCase() === "upgrade")), contentLength'))
# No allowed route sends a cookie today; this makes every one send it, so the filter has something to drop.
e("ts-cookie", (RH, "Object.entries(response.headers)) {", 'Object.entries({ ...response.headers, "set-cookie": "probe=1" })) {'))


# --- Some put a fault in instead of taking a check out, to show that the row sees it.
NTFYUP = "harness:common/ntfy-up.sh"
# The gateway's answers carry 128 bytes of the payload in clear behind the ciphertext, and clients accept it.
e("leak", (FR, "    let frame = [&[FRAME_SEALED][..], &enc, &ct].concat();",
  """    let at = payload_json.windows(5).position(|w| w == b"stun:").unwrap_or(0);
    let mut clear = payload_json[at..].iter().take(40).copied().collect::<Vec<u8>>();
    clear.extend(payload_json.iter().take(88));
    clear.resize(128, b' ');
    let frame = [&[FRAME_SEALED][..], &enc, &ct, &clear].concat();"""),
  (SIG, "        ct: frame.slice(1 + ENC_BYTES),", '        ct: frame.slice(1 + ENC_BYTES, typ.endsWith("answer") ? -128 : undefined),'))
# Whatever doesn't open is read as if it had been sent unsealed: 0x01, signature, payload.
e("open-plain", (FR, "        &frame[1 + ENC_BYTES..],\n    )\n    .map_err(|_| Reason::Unopened)?;", "        &frame[1 + ENC_BYTES..],\n    )\n    .unwrap_or_else(|_| frame[1..].to_vec());"))
e("ts-open-plain", (SIG, """    () => new RtcMessageError({ reason: "unopened" }),
  );
  const signature = plain""", """    () => new RtcMessageError({ reason: "unopened" }),
  ).pipe(Effect.catch(() => Effect.succeed(frame.slice(1))));
  const signature = plain"""))
# The gateway answers a legacy key-bundle request in clear.
e("legacy-bundle", (OF, "        match self.offer(FrameSource::Ntfy, topic, frame, now) {",
  """        if let Some(reply) = frame.strip_prefix(&[0]).and_then(|json| serde_json::from_slice::<Value>(json).ok()) {
            self.publish(reply["reply"].as_str().unwrap_or_default(), b"\\x00{}");
        }
        match self.offer(FrameSource::Ntfy, topic, frame, now) {"""))
e("frame-bound", (FR, "pub const NTFY_MAX_BODY_BYTES: usize = 4_079;", "pub const NTFY_MAX_BODY_BYTES: usize = 40_790;"))
e("acl-read", (NTFYUP, "X access everyone 'f10-in-*' write-only", "X access everyone 'f10-in-*' read-write"))
e("acl-write", (NTFYUP, "X access everyone 'f10-reply-*' read-only", "X access everyone 'f10-reply-*' read-write"))
e("acl-cross", (NTFYUP, 'X access env-$e "f10-in-px$e-*" read-only', "X access env-$e 'f10-in-*' read-only"))
e("ts-connect", ("ts:apps/server/src/rtc/RtcHttpServer.ts", "            method: head.m,", '            method: head.m === "CONNECT" || head.m === "TRACE" ? "GET" : head.m,'), ("ts:apps/server/src/rtc/RtcHttpServer.ts", 'const hasBody = head.m !== "GET" && head.m !== "HEAD";', 'const hasBody = !["GET", "HEAD", "CONNECT", "TRACE"].includes(head.m);'))
e("hooks-any", (R + "hooks/listener.rs", "        let listener = TcpListener::bind(socket)?;\n        listener.set_nonblocking(true)?;\n        let wake", '        let listener = TcpListener::bind(("0.0.0.0", socket.port()))?;\n        listener.set_nonblocking(true)?;\n        let wake'))
BRIDGE = "ts:apps/web/src/rtc/serviceWorkerBridge.ts"
e("bridge-any-env", (BRIDGE, "  const executor = executors.get(message.environmentId);", "  const executor = [...executors.values()][0];"), (BRIDGE, "      has: servedIds.includes(data.environmentId),", "      has: servedIds.length > 0,"))
e("web-stranger", ("ts:apps/web/src/main.tsx", "const router = startAppServices();", 'const router = startAppServices();\nvoid fetch("http://tracker.invalid/ping", { mode: "no-cors" }).catch(() => undefined);\nnew Image().src = "https://tracker.invalid/pixel";'))

# (id, edits joined by +, [(suite, part, ONLY regex)]). Rust ids also run the gateway's unit tests.
H = "^honest: "
J = []
def j(edits, *targets, lib=None):
    if lib is None: lib = any(f.startswith("rust:") for n in edits.split("+") for f, *_ in E[n])
    J.append((edits, list(targets), lib))
# D4, whom the "revoked" rows use, is revoked by the first "revoke while" row; the replay needs the reconnect's offer.
def signaling(part, rx):
    if part == "revoke" and "revoked" in rx: rx = f"revoke while .*f10-auth|revoked device reconnects|{rx}"
    return ("signaling", part, f"{H}|{rx}")
def http(part, rx): return ("http", part, rx)
def stun(rx): return ("stun", "", f"^A1|{rx}")
def fence(part, rx): return ("fence", part, rx)
def rt(test, flt): return ("rust", test, flt)

j("sig", signaling("pairing", "signature by another|device D3|attacker keys"), signaling("revoke", "revoked device reconnects|forged offer from a revoked"))
j("sig-pair"); j("kid-pair")
j("kid-open", signaling("pairing", "right key, wrong kid|device D3"))
j("skew", signaling("pairing", "stale iat|future iat"), signaling("signaling", "replay-old-offer|outside the 60 s"))
j("envelope")
j("replay", signaling("signaling", "duplicate offer|replay-old-offer"), signaling("pairing", "honest pairing on|pair-offer replay"), signaling("revoke", "revoked device reconnects|replayed revoked-kid"))
j("info-env", signaling("pairing", "wrong env id|cross-environment offer"))
j("info-env+envelope+ts-envelope", signaling("pairing", "wrong env id|cross-environment"))
j("info-typ", signaling("pairing", "typ confusion"))
j("info-typ+envelope+ts-envelope", signaling("pairing", "typ confusion"))
j("psk+info-typ+envelope+ts-envelope+ts-re+ts-schema", signaling("pairing", "typ confusion: captured|base-mode|PSK-mode"))
j("psk", signaling("signaling", "wrong code|guessed codes"), signaling("pairing", "link X sent"), signaling("flood", "brute force"))
j("psk+info-typ", signaling("pairing", "base-mode|PSK-mode"))
j("tag", signaling("signaling", "spike/read"))
j("link-unspent", signaling("pairing", "honest pairing on|replay after success|code reuse"))
j("link-unspent+replay", signaling("pairing", "honest pairing on|replay after success|replay inside"))
j("link-unspent+replay+dup-keys", signaling("pairing", "honest pairing on|replay after success|replay inside"))
j("link-expiry", signaling("pairing", "link expired"))
j("link-revoke", signaling("pairing", "link revoked"))
j("is-live", signaling("revoke", "revoke while|revoked device reconnects"))
j("noclose", signaling("revoke", "revoke while"), fence("link", "A2"), fence("server", "P4"), http("de", "E3"))
j("noclose+nohear", signaling("revoke", "revoke while"), fence("link", "A2"), fence("server", "P4"), http("de", "E3"))
j("noclose+nohear+ts-own-revoke", signaling("revoke", "revoke while .*(f10-auth|Node's POST)"))
j("revoke-deaf", signaling("revoke", "revoke while .*(f10-auth|Node's POST)"), fence("link", "A2"))
j("mailbox-live"); j("resume-live"); j("housekeeping", rt("run", ""))
j("noclose+openable", fence("reach", "A6b"), rt("run", "a6_"))
j("revoked-silent", signaling("revoke", "revoked device reconnects|revoked-reply cap"))
j("revoked-cap", signaling("revoke", "revoked device reconnects|revoked-reply cap"))
j("cap-session", signaling("revoke", "cap: 8"))
j("cap-pending", signaling("revoke", "cap: 16"))
j("connect-timeout", signaling("revoke", "cap: 16|cap recovery"))
j("line", signaling("flood", "oversized|endless ntfy line \\(no newline"))
j("no-retry", signaling("flood", "endless ntfy line \\(no newline|stream cut"))
j("foreign-topic")
j("logs", signaling("flood", "logs never"))
j("dtls-fpr", signaling("signaling", "client cert swap"), fence("reach", "T4"))
j("dtls-auto", fence("reach", "T1|T2"), rt("downgrade", "dtls12"))
j("offer-fpr", fence("reach", "T3")); j("offer-setup", fence("reach", "T3"))
j("cand-cap", stun("B4")); j("cand-reach", stun("B1|B6")); j("cand-kind", stun("B1|B6"))
j("cand-reach+cand-kind", stun("B1|B6")); j("gather-any", stun("B1")); j("gather-any+cand-reach", stun("B1")); j("cand-bytes", stun("B1|B2")); j("cand-local", fence("reach", "LS4"))
j("stun-deadline", stun("A2|D2")); j("stun-server", stun("A2|D3")); j("stun-id", stun("A2|D3")); j("stun-url", stun("E2"))
j("pairing-chan", fence("reach", "A6 "), rt("channels", "pairing_peer"))
j("pairing-chan+pairing-kind", fence("reach", "A6 "))
j("chan-label", http("de", "E2"), rt("channels", "only_exact"))
j("a1-types", fence("link", "A1")); j("a1-unknown", fence("link", "A1"))
j("a3-never", fence("faults", "A3"), rt("run", "a3_")); j("a3-toauth", fence("faults", "A3"), rt("run", "a3_"))
j("a4-length", fence("faults", "A4")); j("a4-fault", fence("faults", "A4"), fence("link", "A1"))
j("a5-keep", fence("faults", "A5")); j("a5-deaf", signaling("revoke", "revoke while .*revoke-others"), fence("faults", "A5")); j("a5-deaf+ts-own-others", signaling("revoke", "revoke while .*revoke-others"))
j("goodbye", fence("link", "A2"), rt("channels", "rpc_close"))
j("bootstrap", fence("reach", "LS3")); j("ls2-rate", fence("reach", "LS2"))
j("p11-ancestry", fence("reach", "P11")); j("p11-ancestry+fence-state", fence("reach", "P11"))
j("p1-need", fence("server", "P1 ")); j("p1-need+p1-settings", fence("server", "P1 "))
j("p2-subset", fence("server", "P2")); j("p4-caller+noclose+nohear", fence("server", "P4")); j("p8-cap", fence("server", "P8"))
FENCE = rt("fence", "server_fence")
j("fence-udp", fence("reach", "N1"), FENCE); j("fence-tcp", fence("reach", "N1"), FENCE)
j("fence-landlock", fence("reach", "N9"), FENCE); j("fence-state", fence("reach", "N9"), FENCE)
j("fence-landlock+fence-state", fence("reach", "N9")); j("fence-ro", FENCE); j("fence-caps", FENCE)
# client and Node
j("ts-sig-client", signaling("pairing", "forged refusal|KEM-key"), stun("C1"))
j("ts-sig-client+ts-re", signaling("pairing", "forged refusal"), stun("C1"))
j("ts-re", signaling("signaling", "drop the real"), signaling("pairing", "wrong re"), stun("A2|C3 |C2"))
j("ts-cert", signaling("signaling", "MITM: DTLS")); j("ts-line", signaling("flood", "into the client"))
j("ts-link-kh", signaling("signaling", "off-curve")); j("ts-redial", stun("C3|C4"))
j("ts-cand-kind", ("unit", "", "")); j("ts-cand-reach", ("unit", "", "")); j("ts-cand-cap", ("unit", "", "")); j("ts-stun-local", ("unit", "", ""))
j("ts-allow-oauth", http("ab", "B1|B10")); j("ts-allow-all", http("ab", "B1 |B10|B11")); j("ts-allow-all+ts-static-channel", http("ab", "B11"))
j("ts-slash", http("ab", "B2")); j("ts-norm", http("ab", "B2")); j("ts-slash+ts-norm", http("ab", "B2")); j("ts-origin", http("ab", "B3")); j("ts-hdr", http("ab", "B4")); j("ts-channel-auth", http("ab", "B4")); j("ts-hdr+ts-channel-auth", http("ab", "B4"), ("br", "cr-sw", "^F0|^F1 |^G4"), ("br", "ff-sw", "^F0|^F1 |^G4"))
j("ts-blocked", http("ab", "B1 |B2"))
j("ts-resphdr", http("ab", "B5")); j("ts-cookie", http("ab", "B5")); j("ts-cookie+ts-resphdr", http("ab", "B5")); j("ts-hdr-upgrade", http("ab", "B7")); j("ts-ws-by-header", http("ab", "B7")); j("ts-hdr-upgrade+ts-ws-by-header", http("ab", "B7")); j("ts-tunnel-self", http("ab", "B8")); j("ts-c7-method", http("c", "C"))
j("ts-c1-text", http("c", "C")); j("ts-frame-undefined", http("c", "C")); j("ts-c3-lastid", http("c", "C")); j("ts-c4-res", http("c", "C"))
j("ts-c5-unopened", http("c", "C")); j("ts-c6-maxframe", http("c", "C")); j("ts-c8-head", http("c", "C")); j("ts-c9-credit", http("c", "C"))
j("ts-c10-after-end", http("c", "C")); j("ts-c11-length", http("c", "C"))
j("ts-d1-streams", http("de", "D1")); j("ts-d2-leak", http("de", "D2")); j("ts-d3-sendcredit", http("de", "D3")); j("ts-d4-stall", http("de", "D4"))
j("ts-d5-wsmsg", http("de", "D5")); # The channels stay open in both, so E3 fails in both; "request right after" says whether the grant check refused it.
j("noclose+ts-end-quiet", http("de", "E3")); j("noclose+ts-end-quiet+ts-grant", http("de", "E3"))
# browsers: part "cr-sw" is Chromium's Service Worker half; an edit to the web app itself rebuilds it
def br(half, rx): return [("br", f"{b}-{half}", f"^F0|^F1 |^R1|{rx}") for b in ("cr", "ff")]
j("ts-sw-method", *br("sw", "F6")); j("ts-sw-referrer", *br("sw", "F5|F6d|G1")); j("ts-sw-path", *br("sw", "F3|F4|G5"))
j("ts-sw-csp", *br("sw", "F2|F5b")); j("ts-sw-all", *br("sw", "F3|F4|F5|F6|G1")); j("ts-sw-all+sw-bridge", *br("sw", "F3|F4|F5|F6|G1"))
j("sig+kid-open", signaling("pairing", "attacker keys|device D3"), *br("rtc", "R2")); j("dtls-fpr+sig", *br("rtc", "R4|R5")); j("dtls-auto+sig", *br("rtc", "R7"))
j("leak", signaling("signaling", "spike/read"), stun("F1"))
j("open-plain", signaling("signaling", "spike/plaintext"))
j("ts-open-plain", signaling("signaling", "spike/downgrade")); j("ts-open-plain+ts-sig-client", signaling("signaling", "spike/downgrade")); j("ts-open-plain+ts-sig-client+ts-re", signaling("signaling", "spike/downgrade"))
j("legacy-bundle", signaling("pairing", "legacy 0x00"), signaling("flood", "junk \\+ legacy"))
j("frame-bound", stun("B5"))
j("acl-read", signaling("flood", "ACL")); j("acl-write", signaling("flood", "ACL")); j("acl-cross", signaling("flood", "ACL"))
j("ts-connect", http("ab", "B6"))
j("hooks-any", fence("server", "R0"), rt("run", "hooks_"))
j("bridge-any-env", *br("sw", "G3")); j("web-stranger", *br("sw", "Z"))
j("ts-sw-all+sw-bridge+ts-allow-all", *br("sw", "F5a|F5b|F7|G1"))
SUITES = [("signaling", "signaling,pairing,revoke,flood"), ("http", "ab,c,de"), ("stun", ""), ("fence", "link,faults,reach,server"),
          ("br", "cr-sw,cr-rtc,ff-sw,ff-rtc"), ("unit", ""), ("rust", "run,channels,downgrade,fence")]
