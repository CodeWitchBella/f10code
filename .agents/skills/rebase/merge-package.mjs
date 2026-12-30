// Key-wise 3-way merge of conflicted package.json files, keeping upstream's order and formatting.
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
const git = (...a) =>
  NodeChildProcess.execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 });
const files = process.argv.slice(2);
const flat = (v) => {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const k = Object.keys(v);
    const vals = [...new Set(Object.values(v))];
    if (k.length && k.every((x) => ["types", "import", "default"].includes(x)) && vals.length === 1)
      return vals[0];
  }
  return v;
};
const eq = (a, b) => JSON.stringify(flat(a)) === JSON.stringify(flat(b));
const obj = (v) => {
  v = flat(v);
  return v && typeof v === "object" && !Array.isArray(v);
};
const merge = (b, o, t, path, bad) => {
  const out = { ...o };
  for (const k of new Set([...Object.keys(b), ...Object.keys(t)])) {
    const p = path + "/" + k;
    if (eq(b[k], t[k])) continue;
    if (k in t && obj(t[k]) && obj(o[k])) {
      out[k] = merge(b[k] ?? {}, o[k], t[k], p, bad);
      continue;
    }
    if (!eq(b[k], o[k]) && !eq(o[k], t[k]))
      bad.push(
        `${p}: base ${JSON.stringify(b[k])} up ${JSON.stringify(o[k])} fork ${JSON.stringify(t[k])}`,
      );
    if (k in t) {
      out[k] = flat(t[k]);
      console.log("  fork " + p + " = " + JSON.stringify(flat(t[k])));
    } else {
      delete out[k];
      console.log("  fork deletes " + p);
    }
  }
  return out;
};
for (const f of files) {
  console.log(f);
  const [b, o, t] = [1, 2, 3].map((n) => JSON.parse(git("show", `:${n}:${f}`)));
  const bad = [];
  NodeFS.writeFileSync(f, JSON.stringify(merge(b, o, t, "", bad), null, 2) + "\n");
  if (bad.length) console.log("  BOTH CHANGED\n   " + bad.join("\n   "));
}
