import dgram from "node:dgram";
const [ip, port] = process.argv.slice(2);
const s = dgram.createSocket("udp4");
s.on("message", (m, r) => {
  const b = m[0];
  const kind = b <= 3 ? "STUN" : b >= 20 && b <= 63 ? "DTLS" : "OTHER";
  console.log(`${Date.now()} ${r.address}:${r.port} ${kind} len=${m.length}`);
});
s.bind(Number(port), ip, () => console.log(`sink ${ip}:${port}`));
