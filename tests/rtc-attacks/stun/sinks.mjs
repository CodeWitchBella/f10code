// node sinks.mjs ip:port ... : UDP sinks; one line per packet: <ms> <local port> <src> STUN|DTLS|OTHER len=N
import dgram from "node:dgram";
for (const a of process.argv.slice(2)) {
  const [ip, port] = [a.slice(0, a.lastIndexOf(":")), Number(a.slice(a.lastIndexOf(":") + 1))];
  const s = dgram.createSocket("udp4");
  s.on("message", (m, r) => {
    const b = m[0];
    const kind = b <= 3 ? "STUN" : b >= 20 && b <= 63 ? "DTLS" : "OTHER";
    console.log(`${Date.now()} ${port} ${r.address}:${r.port} ${kind} len=${m.length}`);
  });
  s.bind(port, ip);
}
console.log(`sinks ${process.argv.slice(2).join(" ")}`);
