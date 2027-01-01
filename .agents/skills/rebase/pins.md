# The fork's pins and how to bump them

One commit per pin. Every change under `nix/` changes the hash the host files are published under, so do all `nix/` bumps first and
re-pin what is derived from them (last section) once, at the end. Check a bump's own changelog for behaviour the gateway or VMs rely on.

**Held during a rebase, unless a security advisory names the pinned version:** the crypto and transport pins str0m (and dimpl through it),
aws-lc-rs, rustls, ureq, mimalloc and `@hpke/core`. A break in remote access is hard to tell from upstream drift, so their other bumps are
a step of their own after landing. This is a default: the user can ask for them to move with the rest. `node scripts/f10-vm-host.ts check`
audits the lockfile against RustSec; for `@hpke/core`, check its repository's advisories. Tell the user which newer releases you held back.

## nix/flake.nix and flake.lock

- **Firecracker:** `firecrackerVersion`, its source `hash` and `cargoDeps`' `hash`. If the release's lockfile has a crate
  with an advisory, patch it (06_f10-release.md says how) and drop the patch with the next release that has the fix. The
  guest kernel takes its config from this source, and `f10-vm-launch` compiles in its sha256; both rebuild by themselves.
  After a bump, boot a VM before anything else (SKILL.md step 4). v1.19.0 built, passed every check and two reviews, and then died on
  its first disk write: nixpkgs' musl turns `pwrite` into `pwritev2`, which Firecracker's own filter traps (exit 148; the call's number
  is in `firecracker.log`). `postPatch` works around it; drop that when the release's musl filters allow `pwritev2`.
  `CPU_CONFIG` in `packages/vm-firecracker/src/firecracker.ts` hides nested virtualization; drop it with the first release that does so itself.
- **Guest kernel:** `kernelVersion` and hash: newest patch of the same LTS line. A new line needs Firecracker's config for it.
- **nixpkgs:** `nix flake update nixpkgs --flake ./nix`, or the next `nixos-YY.MM`. Moves rustc, the musl C compilers,
  bwrap and every output's bytes.
- **rust-overlay:** pinned to a commit in `inputs`. It must contain `rust-bin.stable.<nixpkgs' rustc version>`; move it when
  nixpkgs' rustc moves. The gateway's libc is this toolchain's musl, so this is also its musl bump.
- **advisory-db:** `nix flake update advisory-db --flake ./nix`, every rebase.
- **NDK / API level:** `ndkVersion` = react-native's `rootProject.ext.ndkVersion`, `androidApi` = `minSdkVersion` in
  `apps/mobile/app.config.ts`. They follow upstream's React Native; never bump them alone.

## Rust

- **`nix/f10-rtc-native`:** exact `=` pins in four Cargo.toml files (str0m, aws-lc-rs, rustls, ureq, landlock, mimalloc, ...).
  str0m, aws-lc-rs and libc appear in several: move them together. str0m comes from a Git `rev` because 0.26.0 can't take
  dimpl 0.10 (post-quantum key exchange): return to crates.io with its next release, and drop `outputHashes` in `flake.nix` and
  `allow-git` in `deny.toml` then. A new crate needs the user's yes (DECISIONS-phase6
  round 5, in the spec repo). str0m, dimpl (through it), aws-lc-rs and rustls are the trust base: bump each alone, read its diff for DTLS,
  fingerprint and ICE changes, and run every attack suite of SKILL.md step 7 after it. mimalloc: only with the gateway's benchmark.
  Its crate comes from Microsoft's repository since 3.7: check what `secure` turns on in that release's `include/mimalloc/config.h`.
- **`nix/f10-vm-launch`**, **`native/vm-agent`**: `cargo update`, then their tests.
- Compatible updates of the rest: `cargo update` in each workspace. In `nix/f10-rtc-native` a plain one also moves held crates (`ureq-proto`): put those back with `cargo update -p <crate> --precise <version>`.

## Packages

- **npm the fork added:** `@particle/dbus-next` (packages/vm-firecracker), `@hpke/core` (packages/shared),
  `@modelcontextprotocol/sdk` (apps/server). List them from the diff of every `package.json`. `@hpke/core` is signaling
  crypto: when it moves, bump it alone and run `vp test run packages/shared/src/rtc` (cross-checked vectors).
- **Rootfs base:** `FROM node:<version>-<debian>-slim` in `packages/vm-firecracker/image/Containerfile` follows
  `engines.node`. `repro-sources-list.sh` is vendored: newest tag, and the version in the comment.

- **Guest's Codex:** `VERSION` and both `SHA256` in `packages/vm-firecracker/src/codexDrives.ts`. New releases are
  `gh release list -R openai/codex --exclude-pre-releases` (tags `rust-v<version>`); the checksums are the `codex-package-*-linux-musl.tar.gz` lines of
  the release's `codex-package_SHA256SUMS`, compared with a download of your own. CI's host Codex is the same version from npm,
  pinned by `scripts/vm-prove/host-codex`: set it in `package.json` there and run `npm install --package-lock-only --ignore-scripts` in that folder. Then run `vp run vm:prove:codex`
  with that release as `--host-codex`, all parts: it fails on a new request the route doesn't know and on a new tool in
  the host's text generation. It is independent of upstream's `CODEX` pin (the managed ChatGPT runtime), and a guest older than the
  user's models can miss one, so take the newest stable release each rebase. Nothing checks for one between
  rebases: that would take a scheduled job comparing `VERSION` with the latest release's tag.

- **Login VMs' OpenCode:** `OPENCODE_VERSION` and both `SHA256` in `packages/vm-firecracker/src/openCodeDrives.ts`; the checksums are GitHub's
  asset digests of `opencode-linux-{x64,arm64}` in the release `v<version>`, compared with a download of your own. Then run
  `vp run vm:prove:acp --part opencode` and `--part opencode-threads`. The first fails on a tool it doesn't know: find out what the new one does and that the recipe turns it off before adding
  it to `OPENCODE_TOOLS`. Also read the changelog for permissions, policies, managed config, the ids of built-in plugins,
  commands, `in_progress` (only sent once a tool runs) and the text for an unknown tool, which `AcpVmOpenCode.ts` relies on, and measure its memory
  per thread again (`MEMORY_PER_THREAD_MIB`).

## Flatpak (packaging/flatpak/app.f10code.F10Code.yml)

- `runtime-version` and `base-version` move together (freedesktop yearly; the Electron BaseApp must exist for it). Then set
  `GLIBC_BUILD_CEILING` in `scripts/linux-glibc.ts` to the new runtime's glibc.
- git, squashfs-tools, e2fsprogs: `url` and `sha256`, from the project's published checksum.
- A new `finish-args` permission stops in-app updates (the portal refuses it): that is a user decision.

## CI

- `f10-*.yml`: action SHAs with the version comment, rclone (version and sha256, the same everywhere: `git grep -n rclone .github`), the `fedora:<N>@sha256:`
  of `f10-vm-rootfs.yml`, runner labels. Where upstream's workflows pin the same action, use upstream's SHA, unless the fork's is newer (`actions/checkout`).
- `release-desktop.yml`, `ci.yml` and `release.yml` are upstream's; the fork only edits them.

## Containers people run

- ntfy: `rtc-up.sh`, `gateway/tests/run.rs` (two places), `tests/rtc-attacks/env.sh`; keep them equal.
  The ntfy docs name no version on purpose.
  coturn: the digest in `docs/operations/07_f10-stun.md` and `docs/user/remote-access-encrypted.md`, equal. Bumping the
  servers the F10 team runs is not part of a rebase; tell the user a newer one exists.

## Not the fork's

cloudflared is gone with Connect. audio.cpp follows upstream (the fork mirrors it; `f10-mirror.ts --dry-run` checks it), and so does Chrome's headless shell. The fork moved the files that hold both pins, so a merge can lose upstream's bump: compare them with `$NEW_BASE`. So do the speech models: when upstream recommends another under 1 GB or updates one, read its license and update `apps/server/src/speech/mirroredModels.ts`. The
guest's Claude CLI follows the SDK.

## Derived files, once, after every nix/ change

1. `nix build ./nix#f10-gateway-notices` and copy it over `third-party-licenses/gateway/NOTICES.txt`; the same for `f10-vm-notices` and `third-party-licenses/vm/NOTICES.txt`.
2. `vp run mobile:rtc-native --pin`, then `vp fmt apps/mobile/modules/f10-rtc/prebuilt.json`; commit it with `NOTICES.txt`.
3. If a licence check fails, set the label it prints in `third-party-licenses.config.json`.
4. `node scripts/f10-vm-host.ts check`, then `node scripts/f10-vm-host.ts build-x64 --out <scratch folder>`: every flake check, as CI runs them. Then the RustSec audit of the binaries:
   `nix run ./nix#audit -- <scratch folder>/{firecracker,f10-vm-launch,f10-gateway,f10-gateway-arm64}`.
5. `vp run vm:image --base-dir <scratch home>`; it builds host files CI hasn't published yet.
   After the push, **F10 host files** publishes them; then rerun `--pin`, which fails unless CI built the same bytes.
