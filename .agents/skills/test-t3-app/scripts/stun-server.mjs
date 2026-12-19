// node stun-server.mjs <bind-ip>: a minimal STUN binding server on an ephemeral UDP port, for dev
// RTC only (the gateway refuses loopback STUN). Prints "stun <ip>:<port>" once bound.
import * as NodeDgram from "node:dgram";

const MAGIC = 0x2112a442;
const [ip] = process.argv.slice(2);
const socket = NodeDgram.createSocket("udp4");

const xorMappedAddress = (address, port) => {
  const attribute = Buffer.alloc(12);
  attribute.writeUInt16BE(0x0020, 0);
  attribute.writeUInt16BE(8, 2);
  attribute.writeUInt8(1, 5);
  attribute.writeUInt16BE(port ^ (MAGIC >>> 16), 6);
  const octets = address.split(".").map(Number);
  const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  attribute.writeUInt32BE((value ^ MAGIC) >>> 0, 8);
  return attribute;
};

socket.on("message", (message, remote) => {
  if (message.length < 20 || message.readUInt16BE(0) !== 0x0001 || remote.family !== "IPv4") return;
  const header = Buffer.alloc(20);
  header.writeUInt16BE(0x0101, 0);
  header.writeUInt16BE(12, 2);
  header.writeUInt32BE(MAGIC, 4);
  message.copy(header, 8, 8, 20);
  const response = Buffer.concat([header, xorMappedAddress(remote.address, remote.port)]);
  socket.send(response, remote.port, remote.address);
});
socket.bind(0, ip, () => console.log(`stun ${ip}:${socket.address().port}`));
// rtc-up.sh holds stdin open; it closes when the script dies, even by SIGKILL.
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
