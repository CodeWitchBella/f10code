# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

On Windows, clone with long paths enabled so `.repos/` checks out cleanly:

```powershell
git clone -c core.longpaths=true https://github.com/pingdotgg/t3code.git
```

From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Forge mirror (optional)

GitHub is the source of truth; [source.tanstack.com/@pingdotgg/t3code](https://source.tanstack.com/@pingdotgg/t3code) is a two-way mirror for parallel agent work:

```sh
git remote set-url origin https://source.tanstack.com/@pingdotgg/t3code.git
git remote add github https://github.com/pingdotgg/t3code.git
src auth login --web && src auth setup-git
```

With `origin` on the mirror, use `src` instead of `gh`. PRs into `main` still merge on GitHub, and numbers can differ between forges—use the GitHub number in text that reaches GitHub.

## Running dev servers

- `vp run dev` (server + web), `vp run dev:desktop` (Electron), `vp run dev:server`, `vp run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `vp run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only Vite. The checkout needs the desktop frontend plugin in its Vite config and a compatible desktop bridge and server API. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags directly after the task name (e.g. `vp run dev --home-dir /tmp/t3code-dev`, `--browser`).
- **State and ports:** Linked worktrees default to `<worktree>/.t3/userdata` (outranking `T3CODE_HOME`) and seed on first start from a read-only snapshot of `~/.f10/userdata/statev2.sqlite` when it is at most 500 MiB (`--no-seed` or `T3CODE_DEV_SEED=0` skips; `vp run migrate-dev-db` refreshes manually). Plain clones and the main checkout default to `~/.f10/dev`. Never point a dev server at `~/.f10/userdata` (or upstream's `~/.t3/userdata`). Read actual ports from `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Dev gateway:** `vp run gateway` builds `f10-gateway` with `run --dev` compiled in (Nix, `nix#f10-gateway-dev`) and links it at `packages/host-files/gateway/result`. `vp run dev` then runs Node under it: `f10-gateway run --dev … --state <gateway state> --node-state <home>/userdata -- node src/bin.ts …` (an implicit home uses `dev`). The gateway state is `<home>/gateway`, except `dev-gateway` in your own `~/.f10` or `~/.t3`, whose `gateway` is the installed F10's (`devGatewayStateDir` in `packages/host-files`). Dev marks that directory as its own; the skill scripts and `pair --rtc` refuse any other. A dev gateway has no fence, and Node keeps its port and direct auth, so Vite, the CLI and skills work as before. A source change restarts the gateway, which starts a fresh Node. Rebuild it after pulling changes to `nix/f10-rtc-native`: a gateway too old for the flags the desktop passes exits with `unknown flag`, and no server starts. Without the binary, Node runs alone with no encrypted pairing, and dev prints a hint. `F10_GATEWAY_BIN` names another gateway binary for both dev and the CLI. Release builds refuse `run --dev`, and packaged servers refuse a dev gateway. `T3CODE_DEV_MANAGED_POLICY_PATH` reaches the gateway too. The gateway's allocator (mimalloc, secure mode) aborts silently on heap corruption; `MIMALLOC_SHOW_ERRORS=1` in its environment prints why.
- **Encrypted pairing in dev:** with `vp run dev` running, `.agents/skills/test-t3-app/scripts/rtc-up.sh <home> <vite-origin>` runs ntfy 2.38.4 in podman on loopback (with the spec's ACLs and a token) and a STUN server on a non-loopback address, since the gateway refuses loopback STUN. It sets the gateway's settings to them and stays in the foreground; stopping it stops both. Then `node apps/server/src/bin.ts pair --rtc --base-dir <home>` mints a link through that dev gateway only, never the installed F10's. Dev never uses `ntfy.f10code.app` or `stun.f10code.app`; the gateway's defaults for both are the hosted ones, so set `ntfy-url` and `stun-url` (as `rtc-up.sh` does) before turning remote access on.
- **Mobile RTC library:** The Android app links a pinned native library; see [Mobile RTC library](./06_f10-release.md#mobile-rtc-library) for re-pinning and `F10_RTC_NATIVE_DEV`.
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Sharing:** `vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` via `vp build --watch` (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev—Vite proxies `/api` and `/ws` single-origin.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Measure history reads locally

Set `T3CODE_DEBUG_HISTORY_READS=1` in the **server process** environment and restart that server. For a managed service, put the line in `service.env` under its T3 home. Only the exact value `1` enables the probe. Unset it and restart to stop. Existing files remain on disk.

Each minute and on clean shutdown, the server appends one aggregate to `debug/history-reads.ndjson` next to the database, with up to three numbered backups at 4 MiB per file. The probe has no upload path. It keeps source thread IDs in memory for a batched read-only lookup. It writes no IDs, titles, search terms, commands, tool names or content.

- `requests` counts calls by route. `open` counts accepted client open signals and skips receipt replays and plain read marks. Windows, snapshots, history and work pages can load automatically.
- `groups` counts rows by route, item kind, source thread (root, fork or subagent), item age and thread inactivity. Both ages use last update time. Inherited rows count against their source. Tasks delegated from a linked environment count as subagents. If the thread changed after the first read in a group, inactivity is unknown.
- `outputs` counts command and tool rows with output present on detail requests, completed command subscriptions and exports. Completed command subscriptions include guest reads and count the text returned. Results can be clipped. Keep exports separate. Agent rows count after response limits, task result lookups count internal reads, and handoffs count selected rows before delivery.
- Check `droppedRows`, `lostIntervals`, missing time ranges and unknown groups before using a low count. The probe limits each batch to 4,096 distinct counter keys. It cannot see local cache hits, prove a person read an output, or establish that deletion is safe.

### Replay provider

`vp run dev` registers `Replay in VM (dev)`: the real Claude CLI runs in the thread's VM, and the VM proxy answers its API requests from [recordings.ts](../../apps/server/scripts/vm-replay/recordings.ts), so a turn is free and needs no login. Each recording is a model, each prompt plays its next turn, and its tools really run in the guest. It needs KVM (`/dev/kvm`) and a guest image: run `vp run vm:image --base-dir <home>` once per home, where a worktree's home is its `.t3`. It needs `gh` signed in, to check that CI attested the files it downloads. The first VM on a new home takes about a minute, as the server also fetches the guest's Claude. Pick it in the composer, press `Ctrl+Alt+Shift+R`, or start a thread from the CLI:

```sh
node apps/server/src/bin.ts thread start --base-dir .t3 --provider vmReplay --model showcase --worktree main <project> "go"
```

- `todo-list` needs `{"env":{"CLAUDE_CODE_ENABLE_TODO_TOOLS":"1"}}` in the project's `.claude/settings.json`: Claude offers its task tools here only then.
- Only servers run from source with a dev URL have it. `cli.ts build` and `build-exe` fail if a bundle holds it.
- Stopping the dev server saves its running VMs first, which can take several seconds.

The older `Replay (dev)` ran on the host, so dev servers no longer register it. Tests still replay its transcripts ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)).

Subagents and background shells only exist on ACP v2. To see them, add another local ACP agent in Settings → Providers with command `node` and arguments `apps/server/scripts/dev-replay-agent.ts --acp-v2` (absolute path), then pick its `Subagents` or `Background shell` model.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `vp run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, lint and type check of the affected packages, nearby tests, and React Compiler coverage).
- Focused iteration: `vp test run <files>`, `vp run check <paths>`, `vp run knip:check`, `vp run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- `vp run check` is the one static check: format, lint, type errors and the Effect rules in Oxlint's type-aware pass, plus `astro check` for `apps/marketing`. Pass paths to check part of the workspace. It runs `effect-tsgo vp check`, the Effect build of Oxlint; stock `vp lint` and `vp check` reject the config's `effecttsgo` plugin. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
# Linux ARM64: vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `vp run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`) with the `x86_64-unknown-linux-musl` target (`rustup target add x86_64-unknown-linux-musl`, or `aarch64-unknown-linux-musl` for an ARM64 build; it fails without its target, since the server embeds the VM guest agent), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the Linux CLI archive via `--wsl-runtime`; see [release runbook](./03_release.md#windows-payload-topology-and-update-validation). For signing and macOS passkeys, see [release](./03_release.md).
