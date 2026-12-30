// node web-host.mjs <distDir> <appPort> <attackerPort>
// App: http://127.0.0.1:<appPort> serves the built web app (SPA fallback, no-cache).
// Attacker: http://localhost:<attackerPort>/page?html=<base64url> serves that HTML (another site),
// and /redirect307?to=<url> answers 307 to it.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const [dist, appPort, atkPort] = process.argv.slice(2);
// The headers app.f10code.app sends.
const security = {
  "content-security-policy": "frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};
http
  .createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    // A static host has no environment: server paths 404 instead of falling back to index.html.
    if (
      /^\/(api|ws|oauth|mcp|\.well-known)(\/|$)/.test(u.pathname) ||
      u.pathname.startsWith("/__f10/")
    ) {
      res.writeHead(404);
      return res.end("Not Found");
    }
    let p = path.join(dist, decodeURIComponent(u.pathname));
    if (!p.startsWith(dist) || !fs.existsSync(p) || fs.statSync(p).isDirectory())
      p = path.join(dist, "index.html");
    res.writeHead(200, {
      ...security,
      "content-type": types[path.extname(p)] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
    fs.createReadStream(p).pipe(res);
  })
  .listen(Number(appPort), "127.0.0.1");
http
  .createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/redirect307") {
      res.writeHead(307, { location: u.searchParams.get("to") });
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(Buffer.from(u.searchParams.get("html") ?? "", "base64url").toString());
  })
  .listen(Number(atkPort), "127.0.0.1");
console.log(`web host http://127.0.0.1:${appPort}, attacker http://localhost:${atkPort}`);
