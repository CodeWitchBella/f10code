// Helpers on top of common/lib.ts: local STUN servers and UDP sinks (by captured PID), live
// `f10-gateway config set stun-url`, and a raw device offer whose answer is opened.
import fs from "node:fs";
import { spawn } from "node:child_process";
import * as L from "../common/lib.ts";
const { P, sleep } = L;

/** Not loopback: the product refuses local-only STUN hosts (rtcStunUrlProblem "local"). */
export const STUN_HOST = process.env.STUN_HOST!;
export const port = (n: number) => L.PORTS.base + n;
export const stunUrl = (n: number) => `stun:${STUN_HOST}:${port(n)}`;

const pidsDir = `${L.H}/pids`;
fs.mkdirSync(pidsDir, { recursive: true });
export class Proc {
  name: string;
  log: string;
  pid: number;
  constructor(name: string, script: string, args: string[]) {
    this.name = name;
    this.log = `${L.H}/${name}.log`;
    const fd = fs.openSync(this.log, "w");
    const c = spawn("node", [script, ...args], { stdio: ["ignore", fd, fd] });
    this.pid = c.pid!;
    fs.writeFileSync(`${pidsDir}/${name}`, String(this.pid));
    c.unref();
  }
  lines() {
    return fs.readFileSync(this.log, "utf8").split("\n").filter(Boolean);
  }
  mark = 0;
  start() {
    this.mark = this.lines().length;
  }
  fresh() {
    return this.lines().slice(this.mark);
  }
  stop() {
    try {
      process.kill(this.pid);
    } catch {}
    try {
      fs.unlinkSync(`${pidsDir}/${this.name}`);
    } catch {}
  }
}
const here = new URL(".", import.meta.url).pathname;
export const stunServer = (name: string, n: number, mode: string) =>
  new Proc(`stun-${name}`, `${here}../common/stun-server.mjs`, [STUN_HOST, String(port(n)), mode]);
export const sinks = (name: string, addrs: string[]) =>
  new Proc(`sink-${name}`, `${here}sinks.mjs`, addrs);
/** Distinct "ip:port" sources a STUN server log saw since start(). */
export const stunSources = (p: Proc) =>
  new Set(
    p
      .fresh()
      .filter((l) => l.startsWith("req "))
      .map((l) => l.split(" ")[1]!),
  );

/** The gateway applies a setting before its CLI answers; the pause covers a dial already under way. */
export const setStun = async (env: "a" | "b", value: string, settle = 300) => {
  L.setConfig(env, "stun-url", value);
  await sleep(settle);
};
export const savedStun = (env: "a" | "b") => L.readState(env).settings.stunUrl as string;

export type Dev = { env: string; pairing: L.Pairing; actor: string };
/**
 * A raw reconnect offer from a paired device (production sealing, werift SDP, optional extra
 * candidate lines), timed at the proxy from the offer's publish to the environment's answer.
 */
export const rawDeviceOffer = async (
  d: Dev,
  opts: { extraCandidates?: string[]; stripOwn?: boolean; wait?: number; inject?: boolean } = {},
) => {
  const raw = await L.rawSdp();
  let sdp = raw.sdp;
  if (opts.stripOwn)
    sdp = sdp
      .split("\r\n")
      .filter((l) => !l.startsWith("a=candidate:"))
      .join("\r\n");
  if (opts.extraCandidates?.length) {
    const lines = sdp.split("\r\n");
    const at = lines.findIndex(
      (l) => l.startsWith("a=sctp-port") || l.startsWith("a=max-message-size"),
    );
    lines.splice(at >= 0 ? at : lines.length - 1, 0, ...opts.extraCandidates);
    sdp = lines.join("\r\n");
  }
  const reply = await L.replyListener(d.actor);
  const { payload, frame } = await L.sealOffer({
    typ: "offer",
    env: d.env,
    to: d.pairing.pins.keys,
    sender: d.pairing.keys,
    sdp,
    reply: reply.topic,
  });
  const since = L.proxy.publishes.length;
  const body = L.b64u(frame);
  const t0 = Date.now();
  // A hostile ntfy keeps to no size limit: straight into the gateway's stream.
  const res = opts.inject
    ? { status: L.inject(d.pairing.pins.mailbox, body) > 0 ? 0 : -1, text: async () => "" }
    : await fetch(`${L.NT}/${d.pairing.pins.mailbox}`, {
        method: "POST",
        body,
        headers: { "x-harness-actor": d.actor, cache: "no", firebase: "no" },
      });
  await res.text();
  const wait = opts.wait ?? 6000;
  for (let i = 0; i < wait / 20 && reply.frames.length === 0; i++) await sleep(20);
  reply.close();
  const offerEv = L.proxy.publishes.slice(since).find((e) => e.actor === d.actor);
  const ansEv = L.proxy.publishes
    .slice(since)
    .find((e) => e.actor.startsWith("env") && e.topic === reply.topic);
  let answer: any;
  if (reply.frames[0])
    answer = await L.run(
      P.openVerified({
        frame: reply.frames[0],
        environmentId: d.env,
        typ: "answer",
        recipient: d.pairing.keys.kem,
        signer: d.pairing.pins.keys,
      } as any),
    ).catch((e) => ({ error: L.describeError(e) }));
  raw.pc.close().catch(() => undefined);
  return {
    status: res.status,
    bodyBytes: body.length,
    payload,
    answer,
    latency: offerEv && ansEv ? ansEv.at - offerEv.at : undefined,
    sinceMs: Date.now() - t0,
  };
};
export const candidatesOf = (sdp: string) =>
  sdp
    .split(/\r?\n/)
    .filter((l) => l.startsWith("a=candidate:"))
    .map((l) => {
      const f = l.split(" ");
      return {
        comp: f[1]!,
        proto: f[2]!.toLowerCase(),
        addr: f[4]!,
        port: Number(f[5]),
        typ: f[7]!,
        line: l,
      };
    });
