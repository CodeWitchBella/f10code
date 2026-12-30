// Prints conflict hunks compactly: base->upstream diff and base->fork diff per hunk. node hunks.mjs [ctx] files...
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
let a = process.argv.slice(2),
  ctx = 3;
if (/^\d+$/.test(a[0])) ctx = +a.shift();
const d = (x, y) => {
  const t = NodeFS.mkdtempSync(NodeOS.tmpdir() + "/h");
  NodeFS.writeFileSync(t + "/a", x.join("\n") + "\n");
  NodeFS.writeFileSync(t + "/b", y.join("\n") + "\n");
  let o = "";
  try {
    NodeChildProcess.execFileSync("diff", ["-U2", t + "/a", t + "/b"]);
  } catch (e) {
    o = String(e.stdout);
  }
  NodeFS.rmSync(t, { recursive: true });
  return o
    .split("\n")
    .slice(2)
    .filter((l) => !l.startsWith("\\") && l !== "")
    .join("\n");
};
for (const f of a) {
  const L = NodeFS.readFileSync(f, "utf8").split("\n");
  console.log("\n######## " + f);
  for (let i = 0; i < L.length; i++) {
    if (!L[i].startsWith("<<<<<<< ")) continue;
    const s = i;
    const o = [],
      b = [],
      t = [];
    let c = o;
    for (i++; !L[i].startsWith(">>>>>>> "); i++) {
      if (L[i].startsWith("||||||| ")) c = b;
      else if (L[i] === "=======") c = t;
      else c.push(L[i]);
    }
    console.log(
      `---- line ${s + 1}\n` +
        L.slice(Math.max(0, s - ctx), s)
          .map((x) => "   " + x)
          .join("\n"),
    );
    if (!b.length) console.log("[BASE EMPTY]\n>>UP\n" + o.join("\n") + "\n>>FORK\n" + t.join("\n"));
    else {
      console.log(
        "[UPSTREAM]\n" +
          (o.length ? d(b, o) : "(deleted all: " + b.length + " lines)") +
          "\n[FORK]\n" +
          (t.length ? d(b, t) : "(deleted all)"),
      );
    }
    console.log(
      L.slice(i + 1, i + 1 + ctx)
        .map((x) => "   " + x)
        .join("\n"),
    );
  }
}
