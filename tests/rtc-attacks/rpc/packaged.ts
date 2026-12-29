// The rpc channel on a packaged server (SERVER_ARCHIVE=<unpacked server archive>): a release gateway with its full fence, Node
// on its Unix socket only, signaled over the parent fd. rpc/run.sh packaged.
import * as L from "../common/lib.ts";
import * as N from "../http/packaged.ts";
import { clientOn } from "./rpc.ts";
import { waitFor } from "./client.ts";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
let failures = 0;
const row = (name: string, pass: boolean, seen: string) => {
  if (!pass) failures++;
  console.log(`${name} | ${seen} | ${pass ? "PASS" : "FAIL"}`);
};
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
await N.start();
const pair = async (label: string, scopes?: string) => {
  const link = L.mintLink("a", ["--ttl", "20m", ...(scopes ? ["--scopes", scopes] : [])]);
  for (let i = 0; ; i++) {
    const p = await L.prodPair(link, label, { label });
    if (p.ok) return p.value as L.Pairing;
    if (i > 5) throw new Error(L.describeError(p.error));
    await L.sleep(1000);
  }
};
const dial = async (p: L.Pairing, who: string) => {
  const o = await L.prodDial(p, who, { rpc: false });
  if (!o.ok) throw new Error(L.describeError(o.error));
  return { peer: o.value.peer, ms: o.ms, ...(await clientOn(o.value.peer.channel)) };
};
const connected = (label: string) =>
  L.devices("a").clientSessions.find((s) => s.client.label === label)?.connected;
try {
  const full = await pair("full"),
    limited = await pair("limited", "orchestration:read"),
    victim = await pair("victim");
  const a = await dial(full, "full");
  const cfg = await a.call("server.getConfig");
  const write = await a.call("server.updateSettings", { patch: { environmentName: "proved" } });
  const back = await a.call("server.getSettings");
  row(
    "connects, reads, writes",
    cfg.ok && write.ok && back.value?.environmentName === "proved",
    `dial ${a.ms} ms; server ${cfg.value?.environment?.serverVersion}; write ${write.ok || write.error}; read back ${back.value?.environmentName}`,
  );
  const st = L.status("a");
  const port = JSON.parse(
    execFileSync(
      "bash",
      ["-c", `cat ${L.baseDir("a")}/userdata/server-runtime.json 2>/dev/null || echo '{}'`],
      { encoding: "utf8" },
    ),
  ).port;
  const tcp = execFileSync("ss", ["-H", "-ltn", `sport = :${L.PORTS.a}`], {
    encoding: "utf8",
  }).trim();
  row(
    "full fence, no TCP listener",
    st.fence === "full" && tcp === "",
    `fence ${st.fence}; port in the state file ${port}; listeners on --port: ${tcp || "none"}`,
  );
  const l = await dial(limited, "limited");
  const r = await l.call("server.getConfig"),
    w = await l.call("server.updateSettings", { patch: { environmentName: "stolen" } });
  row(
    "limited scopes",
    r.ok && /missing required scope: settings:write/.test(w.error ?? ""),
    `read ${r.ok}; write ${w.error ?? "ALLOWED"}`,
  );
  const v = await dial(victim, "victim");
  await v.call("server.probe");
  const was = connected("victim");
  const t = Date.now();
  L.revoke("a", L.sessionOf("a", "victim")!);
  await waitFor(() => v.closed.at !== undefined, 5000);
  row(
    "revoke closes the live channel",
    was === true && v.closed.code === 1006 && (await a.call("server.probe")).ok,
    `connected ${was}; close code ${v.closed.code} "${v.closed.reason}" after ${(v.closed.at ?? 0) - t} ms; other device still answers`,
  );
  const c0 = connected("limited");
  l.peer.close();
  await L.sleep(700);
  row(
    "close clears the connected state",
    c0 === true && connected("limited") === false,
    `${c0} -> ${connected("limited")}`,
  );
  const t1 = Date.now();
  const pid = L.pidOf("a");
  await N.stop();
  await waitFor(() => gone(pid), 10_000);
  await waitFor(() => a.closed.at !== undefined, 5000);
  await N.start({ keepSettings: true });
  let again: any;
  for (let i = 0; i < 40 && !again; i++) {
    try {
      again = await dial(full, "full");
    } catch {
      await L.sleep(500);
    }
  }
  const cfg2 = await again.call("server.getConfig");
  row(
    "reconnects after a restart on kept state",
    cfg2.ok,
    `close code ${a.closed.code}; answered again ${Date.now() - t1} ms after the stop`,
  );
  again.peer.close();
  const log = fs.readFileSync(`${L.H}/servers/server-a.log`, "utf8");
  const bad = log.split("\n").filter((x) => /ended with an error|Unhandled|Defect/.test(x));
  row("no server defects", bad.length === 0, bad.slice(0, 3).join(" // ").slice(0, 300) || "none");
} catch (e) {
  row("run", false, String(L.describeError(e)));
}
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
await N.stop();
process.exit(failures ? 1 : 0);
