# Starts the Flatpak's backend as the desktop does (apps/desktop/src/gateway/DesktopGateway.ts:
# f10-gateway with the bootstrap JSON on fd 3, pipes on 4-7, the parent socket on 9, Node on its
# link) and asks for the window's bootstrap until the gateway answers with a pairing link. That
# needs Node's HELLO under the Flatpak fence, which nothing else in CI runs. Run it inside the
# sandbox: `flatpak run --command=python3 app.f10code.F10Code -I - <run-dir> <seconds> < this`.
# The link is never printed. Exit 0 on a link; 1 on node_crash_loop, an early exit or the timeout.
import json, os, select, socket, struct, subprocess, sys, time

args = sys.argv[1:]
gateway = "/app/libexec/f10-gateway/f10-gateway"
server = "/app/server/t3"
while len(args) > 2 and args[-2] in ("--gateway", "--server"):
    if args[-2] == "--gateway":
        gateway = args[-1]
    else:
        server = args[-1]
    args = args[:-2]
if len(args) != 2:
    sys.exit("usage: f10-flatpak-smoke.py <run-dir> <seconds> [--gateway PATH] [--server PATH]")
root, seconds = os.path.abspath(args[0]), float(args[1])
t3_home = os.path.join(root, "home/f10")
node_state = os.path.join(t3_home, "userdata")
gateway_state = os.path.join(root, "gateway")
os.makedirs(node_state, exist_ok=True)
os.makedirs(gateway_state, mode=0o700, exist_ok=True)

bootstrap = {
    "mode": "desktop", "noBrowser": True, "port": 3773, "t3Home": t3_home, "host": "127.0.0.1",
    "desktopBootstrapToken": "", "tailscaleServeEnabled": False, "tailscaleServePort": 443,
    "shellEnvironmentPrepared": False, "desktopTelemetryFd": 4, "desktopTelemetryControlFd": 5,
    "desktopAppUpdate": False, "desktopBrowserFd": 6, "desktopBrowserControlFd": 7,
}
r3, w3 = os.pipe()
os.write(w3, (json.dumps(bootstrap) + "\n").encode())
os.close(w3)
r4, w4 = os.pipe()
r5, w5 = os.pipe()
r6, w6 = os.pipe()
r7, w7 = os.pipe()
parent, child = socket.socketpair()
wanted = {3: r3, 4: r4, 5: w5, 6: r6, 7: w7, 9: child.fileno()}
staged = {target: os.dup(fd) for target, fd in wanted.items()}

def place_fds():
    for target, fd in staged.items():
        os.dup2(fd, target)

log_path = os.path.join(root, "stderr.log")
env = dict(os.environ, T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING="1")
with open(log_path, "wb") as log:
    gw = subprocess.Popen(
        [gateway, "run", "--parent-fd", "9", "--link-fd", "8", "--pass-fd", "3,4,5,6,7",
         "--state", gateway_state, "--node-state", node_state, "--", server, "--bootstrap-fd", "3"],
        stdout=log, stderr=log, preexec_fn=place_fds, pass_fds=list(wanted), env=env,
    )
for fd in staged.values():
    os.close(fd)
child.close()
print(f"gateway pid {gw.pid}", flush=True)

result, reason, next_id, buffered = 1, "timed out", 1, b""
start = time.monotonic()
next_request = start + 2
try:
    while time.monotonic() - start < seconds:
        if gw.poll() is not None:
            reason = f"the gateway exited ({gw.returncode})"
            break
        if time.monotonic() >= next_request:
            body = json.dumps({"op": "bootstrap", "label": "smoke", "id": next_id}).encode()
            parent.sendall(struct.pack(">I", len(body)) + body)
            next_id += 1
            next_request = time.monotonic() + 3
        if not select.select([parent], [], [], 0.5)[0]:
            continue
        chunk = parent.recv(65536)
        if not chunk:
            reason = "the gateway closed the parent socket"
            break
        buffered += chunk
        while len(buffered) >= 4:
            (length,) = struct.unpack(">I", buffered[:4])
            if len(buffered) < 4 + length:
                break
            message = json.loads(buffered[4 : 4 + length])
            buffered = buffered[4 + length :]
            if "link" in message:
                message["link"] = "<redacted>"
            print(f"{time.monotonic() - start:.1f}s gateway: {json.dumps(message)[:300]}", flush=True)
            if message.get("ev") == "status" and "node_crash_loop" in message.get("warnings", []):
                reason = "Node keeps crashing (node_crash_loop)"
                raise StopIteration
            if message.get("link") is not None:
                result, reason = 0, "the gateway answered the bootstrap with a pairing link"
                raise StopIteration
except StopIteration:
    pass
finally:
    if gw.poll() is None:
        gw.terminate()
        try:
            gw.wait(15)
        except subprocess.TimeoutExpired:
            gw.kill()
            gw.wait()

print(("ok: " if result == 0 else "FAIL: ") + reason, flush=True)
if result != 0:
    with open(log_path, "rb") as log:
        sys.stdout.write("--- gateway and Node output (last 60 lines) ---\n")
        sys.stdout.write("\n".join(log.read().decode(errors="replace").splitlines()[-60:]) + "\n")
sys.exit(result)
