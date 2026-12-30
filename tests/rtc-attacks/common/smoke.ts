// The harness's own honest path, before any attack: a real Node under a real gateway, paired, dialed
// and answered through the production dialer on werift, then a control that must fail (DTLS 1.2 only).
import * as L from "./lib.ts";
let failures = 0;
const check = (name: string, ok: boolean, seen: string) => {
  if (!ok) failures++;
  console.log(`${name} | ${seen} | ${ok ? "PASS" : "FAIL"}`);
};
const err = (o: L.Outcome) => (o.ok ? "succeeded" : L.describeError(o.error));
const proxyServer = await L.startProxy();
const log = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
const link = L.mintLink("a", ["--ttl", "10m"]);
check("subscription covers the new link", await L.subscribed("a"), JSON.stringify(L.status("a")));
const p = await L.prodPair(link, "smoke");
check(
  "pair",
  p.ok &&
    L.linkState("a", L.parseLink(link).mb) === "gone" &&
    L.sessionOf("a", "smoke") !== undefined,
  `${p.ok ? `ok ${p.ms} ms` : err(p)}; ${L.devices("a").clientSessions.length} device(s)`,
);
if (p.ok) {
  const d = await L.prodDial(p.value, "smoke", { keep: true });
  check(
    "dial + server.getConfig from Node",
    d.ok && d.value.env === L.parseLink(link).env,
    d.ok ? `ok ${d.ms} ms` : err(d),
  );
  if (d.ok) {
    const s = await L.authRequest(d.value.peer, "settings.get");
    check("f10-auth settings.get", s.ok && s.value.topicPrefix === "pxa", s.ok ? "ok" : err(s));
    d.value.peer.close();
  }
  await L.sleep(500); // the closed peer's own log line
  log.start();
  const old = await L.prodDial(p.value, "smoke", { dtlsVersions: ["1.2"] });
  await L.sleep(500);
  // The pairing above never had a channel, and its own peer may end meanwhile.
  const ended = log.ended().filter((e) => e.reason !== "PairingEnded");
  check(
    "control: DTLS 1.2 only never connects",
    !old.ok && ended.length > 0 && ended.every((e) => e.ice && !e.dtls),
    `${err(old)} after ${old.ms} ms; gateway ${JSON.stringify(ended)}`,
  );
  L.revoke("a", L.sessionOf("a", "smoke")!);
  const gone = await L.prodDial(p.value, "smoke");
  check(
    "control: a revoked device is refused",
    !gone.ok && /refusal=revoked/.test(err(gone)),
    err(gone),
  );
}
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxyServer.close();
proxyServer.closeAllConnections?.();
process.exit(failures ? 1 : 0);
