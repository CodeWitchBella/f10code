// A hostile Node: what f10-gateway starts behind its fence instead of the server. It speaks the link
// (one frame = u32 BE length, u8 type, u32 BE chan, payload), echoes DATA, and does what the suite
// asks over a Unix socket in its own folder ($CTL): send any bytes on the link, open listeners, run
// commands inside the fence.
import net from "node:net";
import fs from "node:fs";
import dgram from "node:dgram";
import { execFile } from "node:child_process";
const { CTL, ENV_ID } = process.env;
const link = new net.Socket({ fd: Number(process.env.F10_GATEWAY_FD) });
const frame = (type, chan, payload) => {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const h = Buffer.alloc(9);
  h.writeUInt32BE(5 + p.length, 0);
  h[4] = type;
  h.writeUInt32BE(chan, 5);
  return Buffer.concat([h, p]);
};
link.write(
  frame(
    1,
    0,
    JSON.stringify({
      proto: [1, 1],
      server: "0.6.0-hostile",
      op: Number(process.env.OP),
      environmentId: ENV_ID,
      name: "Hostile",
    }),
  ),
);
const seen = [];
let buf = Buffer.alloc(0);
link.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
    const n = buf.readUInt32BE(0),
      type = buf[4],
      chan = buf.readUInt32BE(5),
      p = Buffer.from(buf.subarray(9, 4 + n));
    buf = buf.subarray(4 + n);
    seen.push({ type, chan, text: p.length < 4096 ? p.toString() : `<${p.length}>` });
    if (type === 3 || type === 4) link.write(frame(type, chan, p));
  }
});
link.on("end", () => process.exit(0));
link.on("error", () => process.exit(0));

const held = [];
const ops = {
  ping: () => ({ pid: process.pid }),
  seen: () => seen,
  send: ({ type, chan = 0, json, text }) =>
    void link.write(frame(type, chan, json ? JSON.stringify(json) : text)),
  raw: ({ hex, end }) =>
    void (end ? link.end(Buffer.from(hex, "hex")) : link.write(Buffer.from(hex, "hex"))),
  flood: ({ type, json, times }) =>
    void link.write(Buffer.concat(Array(times).fill(frame(type, 0, JSON.stringify(json))))),
  listen: ({ host, port, udp }) =>
    new Promise((resolve) => {
      const done = (e) => resolve(e?.code ?? "listening");
      if (udp) {
        const s = dgram.createSocket({ type: host.includes(":") ? "udp6" : "udp4" }, (m, from) =>
          s.send(m, from.port, from.address),
        );
        s.once("error", done).bind(port, host, () => done());
        held.push(s);
      } else {
        const s = net.createServer((c) => c.on("error", () => {}).end("hostile\n"));
        s.once("error", done).listen(port, host, () => done());
        held.push(s);
      }
    }),
  exec: ({ argv }) =>
    new Promise((resolve) => {
      const c = execFile(argv[0], argv.slice(1), { timeout: 15_000 }, (e, stdout, stderr) =>
        resolve({ status: e ? (e.code ?? "killed") : 0, stdout, stderr }),
      );
      c.stdin?.end();
    }),
};
fs.rmSync(CTL, { force: true });
net
  .createServer((c) => {
    let text = "";
    c.on("error", () => {});
    c.on("data", async (d) => {
      text += d;
      if (!text.endsWith("\n")) return;
      const q = JSON.parse(text);
      text = "";
      c.end(JSON.stringify((await ops[q.op](q)) ?? null));
    });
  })
  .listen(CTL);
