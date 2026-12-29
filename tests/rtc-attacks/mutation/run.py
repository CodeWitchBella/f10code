#!/usr/bin/env python3
"""run.py check | list | run|clean|full [--lanes N] [regex...]

Applies one mutation at a time to a scratch copy and runs the rows it aims at. Never touches this checkout:
every lane has its own copy of the repository (this harness included), the Rust sources and the cargo target.

"clean" runs every row selection the table uses on unmutated code: each must be all PASS, because a filter can
leave out a row that another one needs, and then its red means nothing. "full" runs every row of every suite
on unmutated code, for doc.py.

Env: WORK (scratch folder, short path), SRC_TARGET (warm cargo target, optional), SERVER_ARCHIVE (unpacked server
archive, for the fence rows), WEB_DIST (hosted build of apps/web, for the browser rows), PORT_BASE (300 ports per lane).
Needs packages and apps/web/dist in this checkout, and cargo with what nix/flake.nix gives the gateway's build.
Results: $WORK/results/<id>.json, one per mutation; a rerun replaces it. doc.py makes the tables."""
import json, os, queue, re, shutil, subprocess, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import table

HARNESS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(os.path.dirname(HARNESS))
HERE = os.path.relpath(HARNESS, REPO)
RTC = "nix/f10-rtc-native"

def split(path): kind, rel = path.split(":", 1); return kind, rel
def parts(mid): return [] if mid.startswith(("clean ", "full ")) else [x for n in mid.split("+") for x in table.E[n]]

def mutate(text, old, new, nth, where):
    n = text.count(old)
    if nth is None and n != 1: raise ValueError(f"{where}: {n} matches for {old[:70]!r}")
    if nth is not None and n <= nth: raise ValueError(f"{where}: only {n} matches for {old[:70]!r}")
    at = -1
    for _ in range((nth or 0) + 1): at = text.index(old, at + 1)
    return text[:at] + new + text[at + len(old):]

def check():
    wt, bad = REPO, []
    for name in table.E:
        texts = {}
        for path, old, new, nth in table.E[name]:
            kind, rel = split(path); p = os.path.join(HARNESS if kind == "harness" else wt, RTC if kind == "rust" else "", rel)
            try: texts[p] = mutate(texts.get(p) or open(p).read(), old, new, nth, f"{name}: {rel}")
            except (ValueError, OSError) as err: bad.append(str(err))
    print("\n".join(bad) or f"{len(table.E)} edits match, {len(table.J)} mutations"); return bad

class Lane:
    def __init__(self, i):
        self.i, self.dir = i, os.path.join(os.environ["WORK"], "lanes", str(i))
        self.wt, self.rust, self.target = (os.path.join(self.dir, d) for d in ("wt", "rust", "target"))
        self.harness = os.path.join(self.wt, HERE)
        self.port = int(os.environ.get("PORT_BASE", 21100)) + 300 * i
        os.makedirs(self.dir, exist_ok=True)
        cp = lambda a, b: os.path.exists(b) or subprocess.run(["cp", "-a", "--reflink=auto", a, b], check=True)
        cp(REPO, self.wt)
        cp(os.path.join(self.wt, RTC), self.rust)
        if os.environ.get("SRC_TARGET"): cp(os.environ["SRC_TARGET"], self.target)
        shutil.rmtree(self.harness, ignore_errors=True)
        subprocess.run(["cp", "-a", "--reflink=auto", HARNESS, self.harness], check=True)
        if os.environ.get("SERVER_ARCHIVE"): cp(os.environ["SERVER_ARCHIVE"], os.path.join(self.dir, "server"))
        self.env = {**os.environ, "CARGO_TARGET_DIR": self.target, "PORT_BASE": str(self.port)}
        self.restore = {}
        self.built = {}

    def path(self, p): kind, rel = split(p); return os.path.join({"rust": self.rust, "harness": self.harness}.get(kind, self.wt), rel)

    def apply(self, mid):
        for path, old, new, nth in parts(mid):
            p = self.path(path); text = open(p).read()
            self.restore.setdefault(p, text)
            open(p, "w").write(mutate(text, old, new, nth, path))
            if path.endswith("f10-sw.js"): shutil.copy(p, os.path.join(self.wt, "apps/web/dist/f10-sw.js"))
        self.built = {}

    def revert(self):
        for p, text in self.restore.items():
            open(p, "w").write(text)
            if p.endswith("f10-sw.js"): shutil.copy(p, os.path.join(self.wt, "apps/web/dist/f10-sw.js"))
        self.restore = {}

    def sh(self, cmd, env=None, cwd=None, timeout=400):
        """Its own process group, so a timeout ends exactly what this call started."""
        p = subprocess.Popen(cmd, env={**self.env, **(env or {})}, cwd=cwd or self.harness, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, errors="replace", start_new_session=True)
        try: out, _ = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, 15); out, _ = p.communicate(); out += "\nTIMEOUT"
        return p.returncode, out

    def gateway(self, dev):
        if dev not in self.built:
            rc, out = self.sh(["cargo", "build", "--offline", "-p", "f10-gateway", *(["--features", "dev"] if dev else [])], cwd=self.rust)
            if rc: raise RuntimeError("build failed: " + "\n".join(l for l in out.splitlines() if l.startswith("error"))[:400])
            to = os.path.join(self.dir, "gw-dev" if dev else "gw-rel")
            if os.path.exists(to): os.remove(to)
            shutil.copy(os.path.join(self.target, "debug/f10-gateway"), to)
            self.built[dev] = to
        return self.built[dev]

    def web(self):
        """The hosted build of the web app; rebuilt when the mutation touches the app's own code."""
        dist = os.path.join(self.dir, "web")
        if not os.path.exists(dist):
            subprocess.run(["cp", "-a", "--reflink=auto", os.environ["WEB_DIST"], dist], check=True)
        sources = [p for p in self.restore if "/apps/web/src/" in p or p.endswith("/apps/web/vite.config.ts")]
        if sources and "web" not in self.built:
            dist = self.built["web"] = os.path.join(self.dir, "web-mutated"); shutil.rmtree(dist, ignore_errors=True)
            rc, out = self.sh([os.path.join(self.wt, "node_modules/.bin/vp"), "run", "build", "--outDir", dist], env={"VITE_HOSTED_APP_CHANNEL": "nightly"}, cwd=os.path.join(self.wt, "apps/web"))
            if not os.path.exists(os.path.join(dist, "index.html")): raise RuntimeError("web build failed: " + out[-400:])
        dist = self.built.get("web", dist)
        shutil.copy(os.path.join(self.wt, "apps/web/public/f10-sw.js"), os.path.join(dist, "f10-sw.js"))
        return dist

    def cargo_test(self, pick, flt=()):
        rc, out = self.sh(["cargo", "test", "--offline", "-p", "f10-gateway", "--features", "dev", *pick, "--", *flt], cwd=self.rust,
                          env={"F10_FENCE_SCRATCH": os.path.join(self.dir, "fence")})
        failed = sorted(set(re.findall(r"^test (\S+) \.\.\. FAILED", out, re.M)))
        ran = sum(int(a) + int(b) for a, b in re.findall(r"test result: \w+\. (\d+) passed; (\d+) failed", out))
        if not ran: raise RuntimeError("no Rust test ran: " + "\n".join(l for l in out.splitlines() if l.startswith("error"))[:400])
        why = re.search(r"panicked at .*(?:\n.*){0,2}", out)
        return ran, failed, why.group(0)[:300] if why and failed else ""

    def suite(self, suite, part, only, control=False):
        if suite == "rust":
            extra = ["--ignored", "--nocapture"] if part == "fence" else []
            ran, failed, why = self.cargo_test(["--test", part], [*extra, *only.split()])
            return [[f"tests/{part}.rs {only}", "FAIL" if failed else "PASS", f"{ran} ran; failed: {', '.join(failed) or 'none'} {why}"]]
        if suite == "unit":
            _, out = self.sh(["node", "stun/unit.ts"])
        else:
            run = os.path.join(os.environ["WORK"], "r", str(self.i))  # short: a socket path ends at 108 bytes
            shutil.rmtree(run, ignore_errors=True); os.makedirs(run)
            env = {"RUN": run, "ONLY": only, "F10_GATEWAY_BIN": self.gateway(suite != "fence")}
            args = []
            if suite == "br":
                env["BROWSER"], env["PART"] = part.split("-"); args = ["--world"]; env["WEB_DIST"] = self.web()
            elif part: env["PARTS"] = part
            if suite == "fence":
                server = os.path.join(self.dir, "server"); gw = os.path.join(server, "f10-gateway"); os.remove(gw)
                shutil.copy(self.built[False], gw); env["SERVER_ARCHIVE"] = server
            if control: env["CONTROL"] = "1"
            _, out = self.sh([f"{self.harness}/{'browser' if suite == 'br' else suite}/run.sh", *args], env=env)
            open(os.path.join(run, "out.log"), "w").write(out)
        rows = {}
        for line in out.splitlines():
            m = re.match(r"(.*) \| (PASS|FAIL|NOT RUN)$", line)
            if m: f = m.group(1).split(" | "); rows[f[0]] = [f[0], m.group(2), " | ".join(f[2:])[:600]]
        if not rows:
            logs = [os.path.join(run, f) for f in sorted(os.listdir(run)) if f.startswith("run-")] if suite != "unit" else []
            out += "".join("\n" + open(f, errors="replace").read()[-1500:] for f in logs)
        return list(rows.values()) or [[f"{suite} {part}", "NO ROWS", out[-3000:]]]

def run(jobs, lanes):
    out = os.path.join(os.environ["WORK"], "results"); os.makedirs(out, exist_ok=True)
    q = queue.Queue(); [q.put(j) for j in jobs]; lock = threading.Lock()
    def work(i):
        lane = Lane(i)
        subprocess.run([f"{lane.harness}/setup.sh"], env={**lane.env, "F10_GATEWAY_BIN": lane.gateway(True)}, check=True, capture_output=True)
        while True:
            try: mid, targets, lib = q.get_nowait()
            except queue.Empty: return
            t, res = time.time(), {"id": mid, "rows": [], "lib": None, "error": None}
            try:
                lane.apply(mid)
                if lib: ran, failed, _ = lane.cargo_test(["--lib"]); res["lib"] = {"ran": ran, "failed": failed}
                for s, p, only in targets: res["rows"] += [[f"{s}{':' + p if p and s != 'rust' else ''}", *r] for r in lane.suite(s, p, only)]
            except Exception as err: res["error"] = str(err)[:800]
            finally: lane.revert()
            res["seconds"] = round(time.time() - t)
            json.dump(res, open(os.path.join(out, re.sub(r"[^\w+-]+", "_", mid) + ".json"), "w"), indent=1)
            with lock:
                print(f"== {mid} ({res['seconds']} s, lane {i}, {q.qsize()} left)" + (f"  ERROR {res['error']}" if res["error"] else ""))
                if res["lib"]: print("   lib:", ", ".join(x.split("::")[-1] for x in res["lib"]["failed"]) or "still green")
                for s, name, v, _ in res["rows"]:
                    if not name.startswith("honest"): print(f"   {'RED  ' if v == 'FAIL' else 'green' if v == 'PASS' else v} {s} {name[:100]}")
                sys.stdout.flush()
    ts = [threading.Thread(target=work, args=(i,)) for i in range(lanes)]
    [x.start() for x in ts]; [x.join() for x in ts]

if __name__ == "__main__":
    a = sys.argv[1:] or ["list"]
    if a[0] == "check": sys.exit(bool(check()))
    if a[0] == "list": print("\n".join(j[0] for j in table.J))
    if a[0] == "full":
        rx = [x for k, x in enumerate(a[1:], 1) if x != "--lanes" and a[k - 1] != "--lanes"]
        jobs = [(f"full {s} {p}".strip(), [(s, p, "")], False) for s, ps in table.SUITES for p in ps.split(",")]
        run([j for j in jobs if not rx or any(re.search(r, j[0]) for r in rx)], int(a[a.index("--lanes") + 1]) if "--lanes" in a else 2)
    if a[0] in ("run", "clean"):
        lanes = int(a[a.index("--lanes") + 1]) if "--lanes" in a else 2
        rx = [x for k, x in enumerate(a[1:], 1) if x != "--lanes" and a[k - 1] != "--lanes"]
        jobs = [j for j in table.J if not rx or any(re.fullmatch(r, j[0]) for r in rx)]
        if a[0] == "clean": jobs = [(f"clean {' '.join(t)}", [t], False) for t in sorted({t for j in jobs for t in j[1]})]
        run(jobs, lanes)
