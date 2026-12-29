#!/usr/bin/env python3
"""Prints which mutation makes each row fail, as Markdown tables, from $WORK/results (run.py run, run.py full).

Caught by: mutations under which the row said FAIL. Alone green: a part of such a combination under which it
still passed, so another layer holds. A row without either needs a reason in notes.py; doc.py exits 1 if one
has none, or if a reason is given for a row that is caught."""
import glob, json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import table, notes

res = [json.load(open(f)) for f in sorted(glob.glob(os.path.join(os.environ["WORK"], "results", "*.json")))]
full = [r for r in res if r["id"].startswith("full ")]
order = {j[0]: n for n, j in enumerate(table.J)}
runs = sorted((r for r in res if r["id"] in order), key=lambda r: (r["id"].count("+"), order[r["id"]]))
cell = lambda s: re.sub(r"\s+", " ", s).replace("|", "\\|").strip()
short = lambda s, n: s if len(s) <= n else s[: n - 1] + "…"
bad = []

def suites():
    for s, ps in table.SUITES:
        for p in ps.split(","):
            if s != "rust": yield f"{s}:{p}" if p else s

print("### Rows\n")
for key in suites():
    rows = [r for f in full for r in f["rows"] if r[0] == key]
    print(f"#### {key}\n\n| Row | Clean | Caught by | Green under one layer alone | What the row then observed (the deepest mutation), or why none catches it |\n|---|---|---|---|---|")
    for _, name, verdict, _ in rows:
        seen = [(r["id"], v, o) for r in runs for s, n, v, o in r["rows"] if s == key and n == name]
        red = [x for x in seen if x[1] == "FAIL"]
        sets = [set(x[0].split("+")) for x in red]
        alone = [x[0] for x in seen if x[1] == "PASS" and any(set(x[0].split("+")) < s for s in sets)]
        why = notes.why(key, name)
        if not red and not why:
            twin = next((s for r in runs for s, n, v, _ in r["rows"] if v == "FAIL" and n == name and s.split(":")[0] == key.split(":")[0]), None)
            if twin: why = f"the same row is caught in {twin}"
        if verdict != "PASS": bad.append(f"{key}: {name}: {verdict} on clean code")
        if not red and not why: bad.append(f"{key}: {name}: not caught, no reason (green under {[x[0] for x in seen]})")
        text = f"{short(cell(red[-1][2]), 220)}" if red else f"Not caught: {why}"
        if red and why: text += f" ({why})"
        print(f"| {cell(name)} | {verdict} | {', '.join(f'`{x[0]}`' for x in red) or '—'} | {', '.join(f'`{a}`' for a in alone) or '—'} | {text} |")
    print()
print("### Rust tests\n\n| Mutation | Unit tests that fail | Integration tests |\n|---|---|---|")
for r in runs:
    lib = r["lib"]; rust = [x for x in r["rows"] if x[0] == "rust" or x[0].startswith("rust")]
    if lib is None and not rust: continue
    units = ", ".join(f"`{x.split('::')[-1]}`" for x in lib["failed"]) or "none" if lib else "not run"
    integ = "; ".join(f"{cell(x[1])}: {'**fails**' if x[2] == 'FAIL' else x[2]}" + (f" ({short(cell(x[3]), 160)})" if x[2] == "FAIL" else "") for x in rust) or "—"
    print(f"| `{r['id']}` | {units} | {integ} |")
print("\n### Mutations\n\n| Edit | File | What it does |\n|---|---|---|")
used = {n for j in table.J for n in j[0].split("+")}
for n, edits in table.E.items():
    if n not in used: continue
    files = sorted({f.split(":", 1)[1] for f, *_ in edits})
    print(f"| `{n}` | {', '.join(files)} | `{short(cell(edits[0][1]), 90).replace('`', '')}` → `{short(cell(edits[0][2]), 90).replace('`', '')}` |")
print("\n### Mutations nothing catches\n\n| Edit | Why, and what holds |\n|---|---|\n" + "\n".join(f"| `{k}` | {v} |" for k, v in {**notes.UNCAUGHT, **notes.HARMLESS}.items()))
missing = [j[0] for j in table.J if j[0] not in {r["id"] for r in runs}]
caught = [set(r["id"].split("+")) for r in runs if any(x[2] == "FAIL" for x in r["rows"])]
nothing = [r["id"] for r in runs if not any(set(r["id"].split("+")) < c for c in caught) and not any(x[2] == "FAIL" for x in r["rows"]) and not (r["lib"] and r["lib"]["failed"]) and r["id"] not in notes.HARMLESS and r["id"] not in notes.UNCAUGHT]
for r in runs:
    if r["error"] or any(x[2] == "NO ROWS" for x in r["rows"]): bad.append(f"{r['id']}: {r['error'] or 'no rows'}")
bad += [f"no result: {m}" for m in missing] + [f"nothing caught {m}" for m in nothing]
print("\n".join(bad), file=sys.stderr); sys.exit(bool(bad))
