// node stun-server.mjs <bindIp> <port> [honest|fake=ip:port|silent|garbage] ; logs each request source to stdout
import dgram from "node:dgram";
const [ip, port, mode = "honest"] = process.argv.slice(2);
const s = dgram.createSocket("udp4");
const MAGIC = 0x2112a442;
const other = dgram.createSocket("udp4"); // answers from another address than the one asked
other.bind(0, ip);
function xorAddr(addr, p) {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(0x0020, 0);
  b.writeUInt16BE(8, 2);
  b.writeUInt8(0, 4);
  b.writeUInt8(1, 5);
  b.writeUInt16BE(p ^ (MAGIC >>> 16), 6);
  const o = addr.split(".").map(Number);
  const ipn = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  b.writeUInt32BE((ipn ^ MAGIC) >>> 0, 8);
  return b;
}
s.on("message", (m, r) => {
  if (m.length < 20 || m.readUInt16BE(0) !== 0x0001) return;
  console.log(`req ${r.address}:${r.port} mode=${mode} ${Date.now()}`);
  if (mode === "silent") return;
  const txid = m.subarray(8, 20);
  if (mode === "garbage") {
    s.send(Buffer.from([0xde, 0xad, 0xbe, 0xef, 1, 2, 3]), r.port, r.address);
    const w = Buffer.alloc(32);
    w.writeUInt16BE(0x0101, 0);
    w.writeUInt16BE(12, 2);
    w.writeUInt32BE(MAGIC, 4);
    w.fill(0x41, 8, 20);
    xorAddr("6.6.6.6", 6666).copy(w, 20);
    s.send(w, r.port, r.address); // wrong txid
    const t = Buffer.alloc(20 + 12);
    t.writeUInt16BE(0x0101, 0);
    t.writeUInt16BE(400, 2);
    t.writeUInt32BE(MAGIC, 4);
    txid.copy(t, 8);
    s.send(t, r.port, r.address); // bad length
    // Right transaction, wrong server.
    const h = Buffer.alloc(20);
    h.writeUInt16BE(0x0101, 0);
    h.writeUInt16BE(12, 2);
    h.writeUInt32BE(MAGIC, 4);
    txid.copy(h, 8);
    other.send(Buffer.concat([h, xorAddr("6.6.6.6", 6666)]), r.port, r.address);
    return;
  }
  let [a, p] = [r.address, r.port];
  if (mode.startsWith("fake=")) {
    const [fa, fp] = mode.slice(5).split(":");
    a = fa;
    p = Number(fp);
  }
  const h = Buffer.alloc(20);
  h.writeUInt16BE(0x0101, 0);
  h.writeUInt16BE(12, 2);
  h.writeUInt32BE(MAGIC, 4);
  txid.copy(h, 8);
  s.send(Buffer.concat([h, xorAddr(a, p)]), r.port, r.address);
});
s.bind(Number(port), ip, () => console.log(`stun ${mode} on ${ip}:${port}`));
