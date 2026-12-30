// node pick.mjs file spec [file spec ...]; spec = one token per hunk, comma separated:
// u upstream, f fork, b base, uf both, fu both reversed, - neither, k keep conflicted. A single token with * applies to all.
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
const a = process.argv.slice(2);
for (let n = 0; n < a.length; n += 2) {
  const f = a[n];
  const L = NodeFS.readFileSync(f, "utf8").split("\n");
  let spec = a[n + 1].split(",");
  const cnt = L.filter((l) => l.startsWith("<<<<<<< ")).length;
  if (spec.length === 1 && spec[0].endsWith("*")) spec = Array(cnt).fill(spec[0].slice(0, -1));
  if (spec.length !== cnt) {
    console.log(`${f}: ${cnt} hunks but ${spec.length} picks; skipped`);
    continue;
  }
  const out = [];
  let h = 0,
    left = 0;
  for (let i = 0; i < L.length; i++) {
    if (!L[i].startsWith("<<<<<<< ")) {
      out.push(L[i]);
      continue;
    }
    const raw = [L[i]],
      p = { u: [], b: [], f: [] };
    let c = p.u;
    for (i++; ; i++) {
      raw.push(L[i]);
      if (L[i].startsWith(">>>>>>> ")) break;
      if (L[i].startsWith("||||||| ")) c = p.b;
      else if (L[i] === "=======") c = p.f;
      else c.push(L[i]);
    }
    const s = spec[h++];
    if (s === "k") {
      out.push(...raw);
      left++;
    } else if (s !== "-") for (const x of s) out.push(...p[x]);
  }
  NodeFS.writeFileSync(f, out.join("\n"));
  if (!left) NodeChildProcess.execFileSync("git", ["add", f]);
  console.log(`${f}: ok${left ? ` (${left} left)` : ""}`);
}
