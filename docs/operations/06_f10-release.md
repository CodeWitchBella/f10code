# F10 Code release runbook

F10 Code (this fork) ships the headless server archive, an [apt repository](#apt-repository) with its server package, and the desktop app as a [Flatpak](#flatpak), for Linux only, on x64 and arm64, and the [Android app](#android-app), from GitHub Actions to `https://dl.f10code.app/releases`, on two tracks: Nightly and Stable. Upstream's CI flow is in [03_release.md](./03_release.md); of it, F10 reuses only the per-platform [`release-desktop.yml`](../../.github/workflows/release-desktop.yml).

## How a release moves

1. [`f10-release.yml`](../../.github/workflows/f10-release.yml) is scheduled for 03:00 UTC, but GitHub starts it hours late: from 17 to 29 December 2026 between 08:45 and 10:33 UTC, so a nightly comes out mid-morning in Prague. Nothing may rely on the time. If the branch head already carries a release tag, nothing changed and it stops. Otherwise it builds the JS bundle once, packages it on `ubuntu-26.04` (the server archive and the unpacked desktop app the Flatpak repacks) and `ubuntu-26.04-arm` (the server archive), smoke-testing the archive and the `f10-gateway` it bundles, [proves VM isolation](#when-vmprove-blocks-a-nightly) on the x64 archive, and Codex's and OpenCode's in VMs from source, [attacks remote access](#when-the-attack-suites-block-a-nightly), and only then publishes it as Nightly. The archive smoke ([`scripts/smoke-cli-archive.ts`](../../scripts/smoke-cli-archive.ts)) checks that `t3 serve` refuses without the gateway and then runs it under the archive's own. Each Linux job first builds the `f10code-server` `.deb` from its archive and installs it with apt, which brings Ubuntu's `passt` and loads the package's AppArmor profile, so the run under the gateway (`--installed /usr/lib/f10code-server`) uses the package's own files and must show Node's HELLO reaching the gateway with the full fence. Without `--installed`, as on Fedora by hand, the smoke puts the archive's gateway where `install.sh` would. Linux builds run on Ubuntu 26.04 (glibc 2.43); the unpacked desktop app's ELF files must need no newer glibc than 2.42, its Flatpak runtime's ([`scripts/linux-glibc.ts`](../../scripts/linux-glibc.ts)).
2. The same run stages that build for Stable: an attested list of its files and the packages go to the bucket's `staging/v<version>/`, where no feed points. The server archives aren't copied, since they never change in `releases/v<version>/`. A run started by hand does the same.
3. [`f10-promote.yml`](../../.github/workflows/f10-promote.yml) is scheduled for 01:13 UTC, and starts hours late too. It promotes the newest staged build that was staged at least 7 days ago and is not held, then deletes it and every older staged build. Promotion builds nothing: Stable's feeds, Flatpak branch, apt suite and web app start to name the files Nightly has had all week.

So Stable follows Nightly a week behind, one day at a time. Each release tags its commit `f10/v<version>`, which is how the next night knows nothing changed.

A build doesn't know its track, because the same files serve both. Each install does ([`releaseTrack.ts`](../../apps/server/src/cloud/releaseTrack.ts)): the Flatpak's branch, the suite in apt's source, or `~/.f10/runtime/track`, which `install.sh` and `f10 update --channel` write. Servers report it to clients. A version can't tell either, except the `-nightly.YYYYMMDD.N` ones from before both tracks shared one build, which old servers still have.

### When vm:prove blocks a nightly

The `prove` job runs [`vm:prove`](../internals/18_vm-threads.md#proving-a-change) on the x64 server archive of the run, installed as its `.deb` beside the VM launcher's, with a scripted Claude API in place of a login. It has no secrets. `publish` needs its success and checks that it uploads the archive with the proven sha256. The `.deb` that users get is built again, around that same archive, with the gateway's signature added. A failed, skipped or cancelled `prove` blocks the nightly, and there is no override: users stay on the last one. Every job that puts a release out or stages it needs `publish`, so nothing reaches Stable either. What goes up before the gate is named by no feed: the mirrored files, host files and root filesystem, whose addresses are hashes, and the run's own artifacts, the signed ones included.

It proves less than a run by hand: not arm64 (GitHub's ARM runners have no `/dev/kvm`), not the Flatpak, and not that Anthropic accepts what the proxy sends or that a real model understands our tools. So `vp run vm:prove` with a real login stays due after VM changes.

The run's summary names the checks that didn't pass, and the artifact `prove-logs-<attempt>` keeps the output and the logs for 14 days. A run that passed on its second try has both too, for the first.

- **Exit 1: a check failed, was skipped or never ran**, or something stopped the run once it was probing: a VM that got out could be what stopped it. It is not tried again by itself. Treat a failed check as a hole in the isolation until you know better, and run the same thing on your own computer before you re-run the job. A check that was skipped usually means that `example.com` didn't answer: re-run.
- **Exit 124: it took more than 10 minutes.** Not tried again either. The table shows what was known by then; the rest is missing. Treat it like exit 1.
- **Exit 2: it stopped before any probe**, twice. The last line says why: no `/dev/kvm`, a failed download, a VM that never started. GitHub doesn't promise that VMs work on its runners, so this can be theirs. Use **Re-run failed jobs** the same day (other artifacts of the run are kept for one day), or start a new run.
- **GitHub's runners stay broken and a fix must go out.** The way out is a commit on `main` that takes `prove` out of all three places in `publish`, after `vm:prove` passed on your own computer: its `needs`, its `if:`, and `PROVEN` in the step "Check that the x64 archive is the proven and attacked one". Put it back afterwards.
- **The scripted API no longer fits** a newer Claude CLI: the turn, title or delegation checks fail together, while a run with a real login passes. Fix [`scripted-claude.ts`](../../scripts/vm-prove/scripted-claude.ts).

A run with `publish: false` proves too, unless its VM image isn't published yet; the bundle job then warns.

**Codex.** The `prove_codex` job runs `vm:prove:codex` beside it, and blocks a nightly the same way, with the same exit codes. It proves the commit's source and not the archive, because its scripted OpenAI needs a server entry that no bundle may hold. Its logs are `prove-codex-logs-<attempt>`. The way out for broken runners is the same: take it out of `publish`'s `needs` and `if:`. When a newer Codex asks for something else, fix [`scripted-openai.ts`](../../scripts/vm-prove/scripted-openai.ts), or [`codexRoute.ts`](../../packages/vm-firecracker/src/codexRoute.ts) if a turn needs it.

**OpenCode and ACP agents.** The `prove_acp` job does the same with the parts of `vm:prove:acp`, each on a runner of its own, and every part has to pass. Its logs are `prove-acp-<part>-logs-<attempt>`. It downloads OpenCode from its pinned address on GitHub and checks it, and every company it signs in to is a script. `opencode-many` runs only by hand, before a change to how agents share a login VM goes out: 16 agents at once need more memory than a runner has.

### When the attack suites block a nightly

[`f10-rtc-attacks.yml`](../../.github/workflows/f10-rtc-attacks.yml) runs [`tests/rtc-attacks`](../../tests/rtc-attacks/README.md) twice in a release: on the commit's source, with a dev gateway, from the start of the run, and on the x64 server archive once it is built. `publish` needs both, and checks that it uploads the archive the suites passed on. They have no secrets and can't reach the hosted ntfy or STUN. Not covered: arm64, the Flatpak, guest links, and the mutations, which stay a run by hand after gateway changes.

Every row in `expected-rows.txt` has to say PASS. The run's summary names the ones that didn't, and the artifact `attack-logs-<job>-<attempt>` keeps the logs for 14 days. Nothing is tried again by itself.

- **`FAIL`**: treat it as a hole until you know better. Run that suite on your own computer before you re-run the job. Some rows have time limits, so a slow runner can fail one; if the same commit passes on your computer several times, re-run and then make the row less sensitive.
- **`MISSING` or "stopped before its rows"**: the suite broke or its servers didn't start, for example because Docker Hub didn't serve the ntfy image. The log has the reason.
- **"not in expected-rows.txt"**: a row was added or renamed. Record it, as the README says.
- **A fix must go out while the runners are broken.** As with `vm:prove`: after the suites passed on your own computer, a commit on `main` takes `attack_source` and `attack_archive` out of `publish`'s `needs` and `if:`, and `ATTACKED` out of its archive check. Put them back afterwards.

To try a change first, start the workflow by hand on a branch. It builds nothing for release, and takes the current Nightly as the archive.

### Staged builds

A staged build waits in the bucket for a week, and the promote job then signs its packages with our GPG keys, which whoever can write the bucket doesn't have. So each staging job first attests a list of its files with GitHub ([artifact attestations](https://docs.github.com/en/actions/concepts/security/artifact-attestations)): one list each for the Flatpak, the .debs, the web app, the Android app and the release, with the version in every line. The release's list covers everything else in the folder, so also `install.sh`. [`f10-staged.sh`](../../scripts/f10-staged.sh) writes the list again from what comes back from the bucket and asks GitHub whether `f10-release.yml` on `main` attested exactly that one. All are checked before anything is promoted, and the packages and the web app again before they are published. A build with a part missing isn't promoted either, except the web app and the Android app: Stable then keeps the ones it has.

- There is no key to keep or replace, and nothing in the bucket to trust: GitHub holds the attestations. Staging and promotion need GitHub's attestation service and Sigstore to be up. The attestations are public.
- An unattested build is never promoted. That includes every build staged before this check: stage a new one from a commit that has it.
- When the check refuses, it prints the list it made. Compare it with the one in the staging run's log. If a file differs, something changed the bucket: replace its access keys before staging again. If the lists are the same, GitHub or Sigstore didn't answer: run the promotion again.

What the bucket's writers can still do: stop a promotion, remove a hold, and offer an older genuine Stable again. They can also replace what is already published, such as `releases/` and `install.sh`, which nothing signs except the gateway.

## Versions

Every release is `<upstream>-f10.N`, on both tracks, where `N` counts the commits since the nearest stable upstream tag (`vX.Y.Z`). Servers and the desktop app never move down by themselves, so each release must be higher than its track's published one; the script refuses anything else. N grows with every fork commit and every upstream commit a rebase brings in, and restarts when a rebase reaches a newer stable tag, which raises the base version. Nightly tags would not work as the base: several share one base version, so a rebase onto a newer nightly would lower N.

The version is written into the package manifests only inside CI, so release commits never conflict with upstream. Tags are not `v*` because that pattern starts upstream's `release.yml` on the fork.

## Feed layout

Builds bake `https://dl.f10code.app/releases` into the server (`RELEASE_FEED_URL` in [`distribution.ts`](../../packages/shared/src/distribution.ts)), so this layout can never move for installed copies. The R2 bucket serves it from `releases/`:

- `latest-linux.yml`, `nightly-linux.yml`, and the same with `-linux-arm64`: one feed per track and architecture, written by `f10-release.sh` and uploaded with `Cache-Control: no-cache` after the release's files. Servers and `install.sh` read `version` and `databaseMigration` from their own. They began as electron-builder's AppImage feeds; AppImages and desktop .debs are no longer built. An AppImage installed before still reads its feed, sees a newer version and then shows an updater error (`ERR_UPDATER_NO_FILES_PROVIDED`) on each check, since the feed names no file; it never updates again (accepted: release notes point users to the Flatpak). `databaseMigration` is the build's highest server migration, which stands in for upstream's npm `t3code.databaseMigration`: without it, switching tracks is refused as "predates database checks".
- `flatpak-latest-linux.yml`, `flatpak-nightly-linux.yml`, and the same with `-linux-arm64`: what the installed Flatpak reads instead, to learn of its updates. `f10-flatpak.sh publish` writes them last, so they name a version only once the Flatpak repository has it, and an architecture whose build failed keeps its earlier version. A missing one means no update.
- `v<version>/`: each release's server archives `t3-<version>-linux-<x64|arm64>.tar.gz` and their `SHA256SUMS`, which goes up last. Nothing here changes after that. A [signed](#gateway-signing-keys) release also has `gateway-release.json`, which describes the gateways of both architectures, and `gateway-release.json.sig`, and its `SHA256SUMS` lists them: that is how `install.sh` knows it must have them. This is upstream's release-download layout, so the server's download, checksum and update-mirror code works unchanged. `0.1.14-f10.336`, the first release, predates the server and sits in `0.1.14-f10.336/`.
- `F10-Code-x86_64.AppImage`, `F10-Code-arm64.AppImage`, and the `F10-Code-Nightly-*` pair: the last AppImages, from before the Flatpak replaced them. Nothing updates them.

The bucket root serves [`install.sh`](../../scripts/f10-install.sh), which each promotion uploads from the promoted commit. `staging/` holds builds waiting for promotion.

## Flatpak

The Flatpak (`app.f10code.F10Code`, [`packaging/flatpak`](../../packaging/flatpak)) is self-hosted: a GPG-signed OSTree repository at `https://dl.f10code.app/flatpak/repo/`, described by `flatpak/f10code.flatpakrepo`. It is not on Flathub; its runtime (`org.freedesktop.Platform` with `org.electronjs.Electron2.BaseApp`) is, and the `.flatpakrepo` points there for it. There are no single-file `.flatpak` bundles: `flatpak build-bundle` compresses the whole app with LZMA on one core, about 8 minutes in CI, so releases offer the repository only. Users install it as [docs/user/flatpak.md](../user/flatpak.md) says.

### What runs where

The manifest repacks the release's unpacked Electron app (electron-builder's `--target dir`, tarred by the x64 build job) and its server archive (`t3-<version>-linux-<arch>.tar.gz`, unpacked at `/app/server`), and installs the desktop entry `f10-flatpak.sh` writes, the metainfo from `apps/desktop/resources/linux` and the icon from `assets/f10`. The server archive's own `f10-gateway` is removed: the Flatpak's comes from the [host files](#host-files) at `/app/libexec/f10-gateway/`, with its `NOTICES.txt`. The window runs in the sandbox under zypak, and so does the server: the desktop starts `/app/server/t3` directly ([`DesktopBackendConfiguration`](../../apps/desktop/src/backend/DesktopBackendConfiguration.ts)), and it runs in sandbox mode, with VM threads only. Its home is the app's own data folder (`~/.var/app/app.f10code.F10Code/data/f10`), never `~/.f10`: that keeps the paths it hands the host broker the same inside and outside the sandbox. Users updating from the host-server Flatpak start fresh and are told so once ([`DesktopFlatpakMigrationNotice`](../../apps/desktop/src/app/DesktopFlatpakMigrationNotice.ts)). The server archive, not Electron as Node, because it needs only glibc.

Permissions: the window's display (Wayland), sound, GPU, notifications and tray, the network, `~/.ssh/known_hosts` read-only, and nothing else of the host's files, keyring or processes. `known_hosts` lets the desktop say whether the user already trusts a server before [SSH pairing](../internals/05_remote.md#access-and-process-ownership-are-separate) copies settings to it; the gateway's fence hides it from Node, which the smoke checks. No `--filesystem=host`: projects are the app's own clones, or folders the user grants with `flatpak override`. No `org.freedesktop.Flatpak`, so nothing runs outside the sandbox, and the deploy folder holding the binaries the broker runs is read-only to it. No `org.freedesktop.secrets`, which exposes the whole unlocked keyring: the desktop's secrets go through the Secret portal instead (the app turns on Chromium's portal key provider itself, in [`DesktopPreReadyPlatform`](../../apps/desktop/src/app/DesktopPreReadyPlatform.ts)). No `--socket=fallback-x11`: on X11 the window could type into any host window, so `f10code.sh` refuses to start without a Wayland display. No `--device=kvm`, `ssh-auth` socket or anything else of `~/.ssh`: the broker starts Firecracker on the host, and host SSH access is a user override. `$HOME` is temporary in the sandbox and the fence lets Node create nothing in it, so the server installs and runs Claude Code with `data/claude` as its `HOME`; `--persist=.local` keeps Claude's state, and `CLAUDE_CONFIG_DIR=/var/config/claude` (the app's config folder, at a home-independent path) keeps its login and `.claude.json`, a file `--persist` can't keep. `--share=network` also reaches `localhost` services. The broker's socket is in `$XDG_RUNTIME_DIR/app/<id>/`, which every Flatpak shares with the host without a grant. The app updates itself through the Flatpak portal ([`FlatpakUpdater`](../../apps/desktop/src/electron/FlatpakUpdater.ts)), which updates only this app on its installed branch and refuses a build that asks for new permissions: the track's feed says which version is offered, so a feed published before its Flatpak branch offers a version whose update finds nothing yet. Its restart starts the new version through the portal, which waits for the quitting instance's single-instance lock to go.

### Pipeline

- `f10-release.yml`'s `flatpak` job builds x86-64 and ARM64, each on a runner of its own architecture from that run's unpacked app and server archive (`scripts/f10-flatpak.sh build`), with flatpak-builder from Ubuntu, into an unsigned, tarred OSTree repository. Its branch is always `stable`; publishing commits it to the track's branch. Nothing else waits for it, so a broken Flatpak never holds back a release. When only one architecture's fails, the other's is still published, and the failed one keeps its previous version.
  - It then installs that build and starts its backend as the desktop does (`scripts/f10-flatpak.sh smoke`, network off). This is the only run of Node under the Flatpak's own fence (Landlock, which lets Node bind only TCP port 0, and a seccomp filter refusing the protocols Landlock doesn't see, such as MPTCP); the archive smoke runs the server fence. Unless the gateway answers the window's bootstrap with a pairing link and Node has no TCP listener, the job fails and the build is not published. `smoke` installs into a scratch installation of its own (`FLATPAK_USER_DIR`, `FLATPAK_SYSTEM_DIR` and `FLATPAK_CONFIG_DIR` all point at scratch), reading the runtime `deps` put in the user installation through a link. So it runs beside an installed F10 Code, never touches the real installations, and their overrides don't change the fence it tests. It points the host `HOME` and `XDG_RUNTIME_DIR` of its `flatpak run` at scratch, so the app's `~/.var/app` directory never lands in the real home and a running copy's runtime directory is left alone. Then it downloads the Chrome that [`previewBrowser.ts`](../../packages/host-files/src/previewBrowser.ts) pins and [starts it as for a VM's servers](../../scripts/f10-flatpak-browser-smoke.py), on a session bus of its own. It fails when a renderer lacks its own network, pid namespace or seccomp filter, so a new runtime or zypak can stop a release here.
  - It also bundles the VM host binaries (`f10-vm-launch`, `firecracker`, `bwrap`) at `/app/libexec/f10-vm/`, where the host VM broker runs them, and `f10-gateway` at `/app/libexec/f10-gateway/`. They are the bytes the [host files' manifest](#host-files) names, taken from dl.f10code.app's `deps/` copies, which go up before the bundle job. Wrong bytes there fail the build. Their notices (`f10-vm-notices`) go beside them. The sha256s come from the bundle job's `f10-vm-host.ts list` output (`F10_PIN_REFERENCES`). The build checks each file against them, before and after `flatpak-builder`, and fails on a mismatch. A local build with no `F10_PIN_REFERENCES` runs `list` itself, and builds a file that isn't published yet with `nix build ./nix#<name>`.
  - It also builds `git`, `squashfs-tools` and `e2fsprogs` from source into `/app/bin`, for the server inside the sandbox. flatpak-builder installs their licence files itself, except e2fsprogs' `NOTICE`, whose name it doesn't look for. CI caches these built modules (`.flatpak-builder/`, saved before the release's files go in) until the manifest, the SDK or the base app changes.
- After the release's publish, `flatpak_publish` puts the tarred repositories in `staging/v<version>/flatpak/` and runs `scripts/f10-flatpak.sh publish` for branch `nightly`. `f10-release.sh promote` copies the promoted build's to `flatpak/pending/v<version>/`, out of the staging it purges, and `f10-promote.yml`'s Flatpak step (`scripts/f10-flatpak.sh publish-pending`) publishes the newest waiting build to branch `stable` and deletes the waiting folders only then. Both run in the `f10-feed` concurrency group, so only one writes the repository at a time.
- `publish` needs no repository state in CI: it pulls the newest commit of every `app/` ref from dl.f10code.app into a fresh local repository (verifying the summary and commits against the signing key), without the app's files: only `/metadata` and `/files/share/app-info`, which the summary and appstream branches are made from, adds each build's commit to its branch with `build-commit-from` (so the branch's history continues), signs, and regenerates the summary, summary index and appstream branches with `build-update-repo`. It uploads objects the bucket lacks (`--ignore-existing`; they are content-addressed, so never replaced), then `refs/heads`, `config` and the summary files with `Cache-Control: no-cache`, and checks dl.f10code.app serves the new summary. Then comes `flatpak/f10code.flatpakrepo`, written from the key each time, and last the [feeds](#feed-layout) of the architectures it published. An architecture whose feed already names a newer version is left alone, so running an older release's job again takes nobody back. `publish` still accepts `.flatpak` bundles, which builds staged before the tarred repositories hold.
- No static deltas: clients fetch the changed objects. Nothing deletes old commits' objects, so `flatpak update --commit=` can go back; a retention cleanup must keep every object reachable from the refs, and a later prune must not race a publish.

A failed publish can run again: it starts from the summary dl.f10code.app serves, and clients read only that summary, so a publish that failed before the summary went up left nothing they see. A summary that doesn't answer 200 or 404 fails the publish rather than starting a repository without the other branch. A failed stable publish leaves its builds in `flatpak/pending/`, so the next `promote` run of `f10-promote.yml` (daily, or by hand) tries again and fails red until it succeeds; a nightly's is published by the next nightly, or by re-running its `flatpak_publish` job. One failure doesn't heal: [a summary with the wrong signature](#repairing-the-flatpak-summary).

### Repairing the Flatpak summary

A publish that dies between uploading `summary.sig` and `summary` makes every later one stop with `BAD signature`. Set `gpg-verify-summary=false` in `cmd_publish`'s `ostree remote add` on `main`, let one nightly or promotion publish a Flatpak with it (re-running the failed job uses the script of its own commit), and revert it; the commits' signatures are still checked. Never delete the summary instead: on a 404, `publish` starts a new repository without the other branch.

### Flatpak signing key

Flatpak remotes verify GPG signatures, so `publish` refuses to run without `F10_FLATPAK_GPG_PRIVATE_KEY`, failing only its own step. To create the key, once, on a trusted machine, in a checkout whose `gh` default repository is the fork:

```sh
export GNUPGHOME="$(mktemp -d)"
gpg --batch --passphrase '' --quick-gen-key 'F10 Code Flatpak <flatpak@f10code.app>' rsa4096 sign never
gpg --armor --export-secret-keys > f10code-flatpak.private.asc
gpg --armor --export > f10code-flatpak.public.asc
gh secret set F10_FLATPAK_GPG_PRIVATE_KEY --env f10-release < f10code-flatpak.private.asc
```

Keep `f10code-flatpak.private.asc` offline as the backup and delete the temporary `GNUPGHOME`. CI needs it without a passphrase. The public key needs no setup: `publish` exports it into the `.flatpakrepo` (`GPGKey=`, base64 of the binary key). Every installed copy trusts that key, so replacing it means users re-adding the remote; publishing with a new key also fails its own check against the commits the old one signed, until the repository is started afresh.

## Apt repository

A signed apt repository at `https://dl.f10code.app/apt` (the bucket's `apt/`) lists `f10code-server`, the server archive as a systemd service started by `f10-gateway`, and `f10code-vm-launcher`, the rootless VM launcher ([`nix/f10-vm-launch`](../../nix/f10-vm-launch)) as its own package, so `apt upgrade` keeps both current. A third package, `f10code-archive-keyring`, keeps the [signing key](#apt-signing-key) on each host current. [`scripts/f10-apt.sh`](../../scripts/f10-apt.sh) builds the packages and publishes the repository. The desktop app's .debs it listed before are no longer built; the desktop app is the Flatpak.

- Suites `stable` and `nightly`, one per track, component `main`, architectures `amd64` and `arm64`. Each suite lists one release: its server .deb and its launcher for each architecture, and the keyring for `all` (`publish` lists `arm64` and the keyring only when the set has their .debs, so a set staged before them still publishes). All packages take the release's version with every `-` as `~`, as electron-builder wrote the old app .debs' (`0.1.14~f10.336`).
- `pool/<sha256>/<package>_<version>_<arch>.deb`: content-addressed like `deps/`, because a re-run builds the same version with other bytes. Immutable; nothing deletes old ones yet.
- `dists/<suite>/`: `Release`, `InRelease` and `Release.gpg`, and `main/binary-<arch>/Packages(.gz)`, all `Cache-Control: no-cache`. The indexes are also at `by-hash/SHA256/<sha256>` (`Acquire-By-Hash`), so a client that read the previous `InRelease` while a publish was uploading still finds the indexes it names.
- `f10code-archive-keyring.gpg`: the public key (both, while [one replaces the other](#replacing-the-apt-key)), binary. The committed [`packaging/apt/f10code-archive-keyring.asc`](../../packaging/apt/f10code-archive-keyring.asc) is the same, armored. Sources written before `<suite>.sources` existed name this file.
- `stable.sources` and `nightly.sources`: the apt source of each suite with the armored key in it, so a host downloads one file. Each publish writes its own suite's.

The launcher's package ([`packaging/apt/vm-launcher`](../../packaging/apt/vm-launcher)) holds the `f10-vm-launch` the [host files' manifest](#host-files) names at `/usr/libexec/f10-vm/`, its AppArmor profile (a conffile) and its `/dev/kvm` udev rule; its maintainer scripts load and unload both and remove what the old `vm install-launcher` script left in `/etc/udev/rules.d` and `/usr/libexec/f10-vm`. The server's package ([`packaging/apt/server`](../../packaging/apt/server)) unpacks the archive at `/usr/lib/f10code-server/`, with `f10-gateway` beside `t3` and its AppArmor profile; its unit runs the gateway, which starts `/usr/lib/f10code-server/t3 serve` (no service launcher: a .deb's files change only with `apt`). It depends on the launcher of exactly its own version, because a server refuses a launcher that pins other binaries, and on the tools the server makes VMs with. No package adds the repository: users do that themselves ([install.md](../user/install.md#ubuntu)).

The launcher depends on the keyring's package ([`packaging/apt/keyring`](../../packaging/apt/keyring)), so every host with one of our packages has it. Its `postinst` writes the committed key into the `f10code.sources` the user downloaded. The key stays inside that file rather than the file naming the package's copy, because then removing the package would break `apt update`.

### Pipeline

- `f10-release.yml`'s `apt_debs` job runs `f10-apt.sh build-keyring`, `build-launcher` and `build-server` (from that run's server archive) after the bundle, the `vm_host` job and the build, so only on publishing runs: for each architecture it downloads the launcher from `deps/`, or builds the x64 one with `nix build ./nix#f10-vm-launch`, checks it against the sha256 the bundle job listed, and packs each package with `dpkg-deb --root-owner-group`. The launcher package's `copyright` holds the notices of everything Nix built into the VM files.
- After the release's publish, `apt_publish` puts the run's .debs in `staging/v<version>/apt/` and runs `f10-apt.sh publish` for suite `nightly` with them; `f10-release.sh promote` copies them to `apt/pending/v<version>/`, and `f10-promote.yml`'s apt step (`f10-apt.sh publish-pending`) publishes the newest waiting set to suite `stable`, then deletes the waiting folders. `apt_publish` runs in a concurrency group of its own (`f10-apt-nightly`), not `f10-feed`, where a third queued job would cancel it while it waits; each writer touches only its own suite plus content-addressed pool files, so they can overlap.
- `publish` keeps no state: it copies the .debs into a fresh tree, generates the indexes with `apt-ftparchive`, signs, and uploads the pool and `by-hash/` files the bucket lacks, then the indexes, then `Release` and its signatures, and checks dl.f10code.app serves the new `InRelease`. It refuses a version older than the suite lists.

Nothing waits for `apt_publish`, so a failure never holds back the rest of the release. A failed nightly publish is fixed by the next nightly, or by re-running the job; a failed stable one leaves its .debs in `apt/pending/`, so the next `promote` run tries again and fails red until it succeeds.

### Apt signing key

apt verifies the repository's signatures against the key in the `.sources` file users download (or, in older setups, `apt/f10code-archive-keyring.gpg`), so `publish` refuses to run without `F10_APT_GPG_PRIVATE_KEY`, or when its key isn't in the committed public key file, failing only its own step. To create the key, once, on a trusted machine, in a checkout whose `gh` default repository is the fork:

```sh
export GNUPGHOME="$(mktemp -d)"
gpg --batch --passphrase '' --quick-gen-key 'F10 Code apt <apt@f10code.app>' rsa4096 sign never
gpg --armor --export-secret-keys > f10code-apt.private.asc
gpg --armor --export > packaging/apt/f10code-archive-keyring.asc
gh secret set F10_APT_GPG_PRIVATE_KEY --env f10-release < f10code-apt.private.asc
```

Commit the public key, keep `f10code-apt.private.asc` offline as the backup, and delete the temporary `GNUPGHOME`. CI needs it without a passphrase.

#### Replacing the apt key

A host trusts the keys in its `f10code.sources`, which `f10code-archive-keyring` rewrites on each update. So the new key has to reach hosts in a release the old key signed:

1. Create the new key as above, but export both public keys into one block: import the committed file into the new key's `GNUPGHOME`, then run `gpg --armor --export > packaging/apt/f10code-archive-keyring.asc`. Commit it and leave the secret as it is.
2. Wait until both suites list a release with both keys, and then long enough for hosts to update.
3. Set `F10_APT_GPG_PRIVATE_KEY` to the new key. Both suites are signed with it from their next publish.
4. Once every suite's release is signed with the new key, commit a file with only the new key.

A host that didn't update between steps 1 and 3 refuses the repository until its user downloads the `.sources` file again, and so does one whose source names a key file instead of holding the key. A leaked key can't wait for step 2: replace it at once, and tell users to download the file again.

## Third-party files

The third-party binaries F10 Code downloads at runtime (Firecracker, the guest kernel, audio.cpp's libraries and data) come from the bucket's `deps/<sha256>/<file name>`: upstream's bytes unchanged, or the fork's own reproducible build ([host files](#host-files)). So do the recommended speech models under 1 GB, the silence detector they need, and the transcript cleanup model.

These stay with whoever makes them, because we may not redistribute them, can't keep up or would store too much: Claude (Anthropic's downloads.claude.ai), Codex (GitHub and npm), the headless browser (Google's storage), the other speech models and the word timing model (Hugging Face; the app says so before a download), and website icons (Google's favicon service). [`/legal`](../../vm-fork/site/legal.html) and [`telemetry.md`](../user/telemetry.md) tell users about them, so change those along with this list.

Each upstream pin is an `upstream` URL and the sha256 of the bytes it serves, kept beside the code that downloads it ([`audio-cpp/src/runtime.ts`](../../packages/audio-cpp/src/runtime.ts), [`speech/mirroredModels.ts`](../../apps/server/src/speech/mirroredModels.ts)); [`mirroredUrl`](../../packages/shared/src/distribution.ts) derives the download URL from it.

[`f10-mirror.yml`](../../.github/workflows/f10-mirror.yml) runs [`scripts/f10-mirror.ts`](../../scripts/f10-mirror.ts) on every push to `main` that touches those files, every Monday, and before every release from `f10-release.yml`. It uploads each pinned file the bucket lacks after checking upstream's bytes against the pin, and never replaces an object: the key names its content.

To add or bump an upstream pin, change its `upstream` and `sha256` (from upstream's published checksums where there are any), and list a new pin source in the script and in the workflow's `paths`. `node scripts/f10-mirror.ts --dry-run` downloads every pin and checks it without uploading. Until the push to `main` has mirrored it, the new URL answers 404.

A model whose file doesn't carry its license names its license and notice files as `licenses`, which go up beside it. Read them before adding a model: some allow no redistribution or no commercial use. A model upstream adds or updates downloads from Hugging Face until its sha256 is in `mirroredModels.ts`, so check the recommended ones after a rebase. Leave out those over 1 GB, which would fill the bucket.

The same script copies the spellcheck dictionaries of the desktop app's Electron version to `spellcheck/v<version>/`, since Chromium would fetch them from Google. A new Electron needs no change here.

## Feeds

[`f10-feeds.yml`](../../.github/workflows/f10-feeds.yml) publishes the lists that change between releases to `feeds/` every day: `model-manifest.json`, upstream's from its `main`, and `model-prices.json`, LiteLLM's (MIT) cut down to the fields usage pricing reads. [`f10-feeds.ts`](../../apps/server/scripts/f10-feeds.ts) checks both with the server's own parsers. When one fails, so does the run, and the last good copies stay up.

To change the model list for this fork, edit [`model-manifest-overrides.json`](../../apps/server/scripts/model-manifest-overrides.json) and push. It is a JSON Merge Patch over upstream's file: objects merge, `null` removes a key, and an array replaces the whole array.

## Host files

The guest kernel, Firecracker, bwrap, the rootless VM launcher `f10-vm-launch` and the auth gateway `f10-gateway` are not upstream's bytes: [`nix/flake.nix`](../../nix/flake.nix) builds them bit for bit from source, with nixpkgs pinned by `nix/flake.lock`: the kernel from kernel.org's with the guest config Firecracker's CI uses for that kernel line, Firecracker as a static musl binary like upstream's release, `f10-vm-launch` (from [`nix/f10-vm-launch`](../../nix/f10-vm-launch)) the same way, and the gateway (from [`nix/f10-rtc-native/gateway`](../../nix/f10-rtc-native/gateway)) as static musl for x64 and arm64 (`f10-gateway-arm64`, cross-built), with its notices (`f10-gateway-notices`). The launcher runs only the bwrap and Firecracker whose sha256s it was built with, taken from the flake's own outputs. No sha256 of them is kept in Git: the flake and its lock decide the bytes. The same build publishes the mobile app's native RTC library (from [`nix/f10-rtc-native`](../../nix/f10-rtc-native)): a static library per Android ABI, zstd-compressed (`f10-rtc-native-arm64-v8a`, `f10-rtc-native-x86_64`), and its notices (`f10-rtc-native-notices`), built with Rust's official Android std (`rust-overlay`, pinned in `flake.lock`) and the NDK react-native uses. The manifest lists them, but they aren't host files: servers, dev records and `list` leave them out.

[`f10-vm-host.yml`](../../.github/workflows/f10-vm-host.yml) builds them once per change to `nix/` ([`scripts/f10-vm-host.ts`](../../scripts/f10-vm-host.ts)), on the push to `main` and before every release from `f10-release.yml`, and uploads each to `deps/<sha256>/<name>`, then `vm/host/<nixHash>/manifest.json` with their sha256s and sizes. `nixHash` is the hash of the files Git tracks in `nix/` (`f10-vm-host.ts hash`); its jobs check for the manifest before installing anything, so a release whose `nix/` is published spends seconds on it. The arm64 kernel, Firecracker, bwrap and launcher are built natively, by the workflow's `arm64` job (`build-arm64`), beside the `x64` job, which builds the rest and checks it (`build-x64`), and the `checks` job, which runs the tests (`check`). When all three pass, the `publish` job merges the files into the one manifest, the arm64 ones as `<name>-arm64`, audits them (`merge`) and uploads everything. A published manifest is never changed, so adding a file to it needs a change under `nix/`. The release's bundle job waits for it, checks it ([below](#checking-the-manifest)), and bakes the manifest into the server (`T3CODE_VM_HOST_FILES` in [`apps/server/vite.config.ts`](../../apps/server/vite.config.ts)): installed servers check every download against the sha256s they shipped with, so the bucket alone can't change what their hosts run. The gateway is not downloaded at runtime: each release's Linux jobs fetch the pinned `f10-gateway` for their architecture and its notices from `deps/`, check them against the manifest, run [`scripts/f10-gateway-smoke.sh`](../../scripts/f10-gateway-smoke.sh) on it (no `+dev` build, `run --dev` refused, the debug-only `F10_GATEWAY_TEST_UNFENCED` hatch absent and ignored, and the crates its `.dep-v0` lists: str0m and aws-lc-rs, no OpenSSL), and put it beside `t3` in the server archive, where `install.sh` and the apt package take it from. The Flatpak bundles the same bytes. A dev checkout records the manifest of its `nix/` with `vp run vm:image`, which checks the manifest too (so `gh` must be signed in) and builds the files with Nix while CI hasn't published them. The manifest's path, `vm/host/`, predates the gateway.

Before uploading anything, the workflow runs the flake's checks: the gateway's tests (`f10-gateway-tests`), its release guards (`f10-gateway`, which also fails when either release binary still names the test hatch), and `f10-gateway-notices`, which fails when the committed [`third-party-licenses/gateway/NOTICES.txt`](../../third-party-licenses/gateway/NOTICES.txt) differs from the notices the build generates, or when `third-party-licenses.config.json` labels them with other licences than the linked crates declare. That file is outside `nix/`, so the check evaluates the checkout as a `git+file` flake: `nix build "git+file://$PWD?dir=nix#checks.x86_64-linux.f10-gateway-notices"`; after a dependency change, copy `nix build ./nix#f10-gateway-notices` over it. `f10-vm-notices` does the same for Firecracker, bwrap, the kernel and the launcher, with [`third-party-licenses/vm/NOTICES.txt`](../../third-party-licenses/vm/NOTICES.txt). A notices edit changes no `nixHash`, so every release run and the Monday run check again even when the host files are already published. For the mobile library they run its tests, rustfmt, clippy, that the committed header is cbindgen's output, `cargo deny` (licences, bans, sources), `cargo audit` of its `Cargo.lock` against the RustSec database pinned in `flake.lock` (`nix flake update advisory-db` bumps it), and the Android build's own checks: no test-only feature or symbol in a library, every crate it links in `NOTICES.txt`, and a shared object linked from it the way the app links it aligned to 16 KiB pages. `f10-rtc-native-notices` fails when `third-party-licenses.config.json` labels the mobile library's notices with other licences than its linked crates declare (the notices themselves are the published ones `prebuilt.json` pins).

The build then audits Firecracker and `f10-vm-launch` for both architectures and both gateways. The flake's `audit` app runs nixpkgs' `cargo audit bin`, which reads the dependency list cargo-auditable embeds in each binary and checks it against the RustSec advisory DB at the revision `nix/flake.lock` pins (`nix flake update advisory-db --flake ./nix` bumps it, which changes the nixHash); the mobile library is static, which cargo-auditable doesn't reach, so the app audits `nix/f10-rtc-native/Cargo.lock` instead. A vulnerability fails the job, and so the release; unsound and yanked crates only warn. The Monday run audits the published binaries against the current DB (`audit --live`) and fails when an advisory appears for ones already shipped. Fix it with a Firecracker release whose `Cargo.lock` has the fixed crate, or meanwhile patch the release's `Cargo.lock` in the flake: `cargo update -p <crate> --precise <version>`, copied over it in `postPatch`, with `cargoDeps` from the same file (the launcher's is `nix/f10-vm-launch/Cargo.lock`); an advisory that doesn't apply goes in `auditIgnores` in the flake, with the reason. To audit a build by hand: `nix run ./nix#audit -- $(nix build ./nix#firecracker ./nix#f10-vm-launch ./nix#f10-gateway ./nix#f10-gateway-arm64 --no-link --print-out-paths)`.

### Checking the manifest

Whoever can write the bucket could replace a manifest and the files it names. So the `publish` job attests the manifest before uploading it, and everything that takes one goes through [`scripts/f10-manifest.sh`](../../scripts/f10-manifest.sh): the workflow's own "already published" check, the release's bundle job, the desktop jobs, and `vm:image`. It asks GitHub whether `f10-vm-host.yml` on `main` attested exactly those bytes, and refuses a manifest whose `nixHash` isn't the checkout's, which would be a genuine one of another `nix/`. The [VM root filesystem](#vm-root-filesystem)'s manifests are attested by `f10-vm-rootfs.yml` and checked the same way, by `inputsHash`. Only a missing manifest counts as unpublished. Any other failure stops the release. A workflow that calls one of these must grant `attestations: read`, or the `publish` job's `id-token: write` and `attestations: write`.

This doesn't catch a poisoned [Nix cache](#nix-cache): the workflow attests what it built from it.

#### A manifest without an attestation

Manifests from before this check have none, and it can't be added: attesting one now would vouch for bytes nobody checked. The commits that introduced it changed `nix/` and the image folder, so their manifests are new ones. If either goes back to a state from before, releases stop with "can't be shown to be the one … published". Delete that `manifest.json` from the bucket and run `f10-vm-host.yml` or `f10-vm-rootfs.yml` on `main`: it builds and attests the files again. For a root filesystem delete its `rootfs.ext4.zst` too, which the new build may not match and never replaces; servers from before the check can't start their first VM until it is back. If a manifest that was attested stops passing, something changed the bucket: replace its access keys first.

Don't re-run a workflow run from before this check, or build a `ref` from before it: the first uses the old workflow, which trusts the bucket, and the second fails, having no script.

### Source of the kernel and bwrap

The kernel is GPL and bwrap LGPL, so their source is served beside them. `deps/<sha256>/SOURCE.txt`, in the folder of each published kernel and bwrap, links the files that rebuild it: `linux-source` (kernel.org's tarball), `f10-vm-source` (our patches, bwrap's source and the Nix recipe, from [`nix/vm-source`](../../nix/vm-source)) and the kernel's `.config` for that architecture. The manifest lists them like any other file, but nothing downloads them at runtime. A cleanup must keep them as long as it keeps the binary.

### Changing a host file

To bump one, change the version and source hash in the flake (or `nix flake update` for nixpkgs) and push. Anyone can check a published file: `nix build ./nix#vmlinux` and compare `sha256sum result` with the manifest of that commit's `nix/`. A file with new bytes changes the image's inputs, so every server downloads it again.

### Gateway signing keys

The gateway installs a newer release by itself only when one of the keys in [`release-keys.txt`](../../nix/f10-rtc-native/gateway/src/update/release-keys.txt) signed it ([why](../internals/07_server-updates.md#the-gateway-updates-itself)). While that file lists no key, releases go out unsigned and no gateway takes an update. From the first commit that lists one, `f10-release.yml` signs every release or fails.

**Anyone who can push to `main` can get a gateway signed**, and can take the key: a workflow on `main` can name the environment that holds it. That includes an agent using such a login. `main` is unprotected and signing asks nobody, on purpose, so that nightlies need no one. The rest of a release has no stronger guard: whatever `f10-release.yml` on `main` builds is attested, and publishing signs its packages.

What the signature adds is that the bucket can't swap the gateway. The `gateway_rebuild` job builds the x64 and arm64 gateways again from the commit, without secrets and with only cache.nixos.org, and the `sign` job signs only when those are the files the release ships. One signature covers both. `sign` is the only job with the key. It refuses a commit that isn't on `main`, one more than a day in the future and one older than Nightly's last signed release. The number it signs is the commit's time. Before anything goes out, [`f10-gateway-release.sh`](../../scripts/f10-gateway-release.sh) checks each architecture's server archive and `.deb`, and the Flatpak, against the signature again, also at promotion. Whether a build must be signed is decided by `main`'s list alone, never by the build. The script never runs the gateway: those jobs hold other secrets, and the gateway came through the bucket.

The signature covers the gateway only. The rest of a staged build is covered by its [attestation](#staged-builds).

#### First setup

Do this in order, on a Linux computer you trust, in a checkout of `main`. The commands work in bash and fish. Until step 6, nothing changes for releases.

1. **Environment first.** GitHub → Settings → Environments → New environment: `f10-release-signing`. Deployment branches and tags: Selected, `main` only. No required reviewers, or every nightly waits. Turn off "Allow administrators to bypass configured protection rules". If a run names the environment before it exists, GitHub creates it without the branch rule. Check it:

   ```sh
   gh api repos/CodeWitchBella/f10code/environments/f10-release-signing --jq '{can_admins_bypass, rules: [.protection_rules[].type]}'
   gh api repos/CodeWitchBella/f10code/environments/f10-release-signing/deployment-branch-policies --jq '[.branch_policies[].name]'
   ```

   This must print `{"can_admins_bypass":false,"rules":["branch_policy"]}` and `["main"]`.

2. **Make the keys** in `$XDG_RUNTIME_DIR`, which is in memory only. They are gone when you log out, so finish step 5 first:

   ```sh
   nix run ./nix#f10-release-sign -- keygen --out "$XDG_RUNTIME_DIR/f10-keys" ci backup
   ```

3. **Add the secret** to the environment, not to the repository, where every workflow could read it:

   ```sh
   gh secret set F10_GATEWAY_SIGNING_KEY -R CodeWitchBella/f10code --env f10-release-signing < "$XDG_RUNTIME_DIR/f10-keys/ci.key"
   ```

4. **Store the backup** `backup.key` in two offline places, such as an encrypted USB stick and a printed copy (it is one line of 128 characters). Never on GitHub.
5. **Check each stored copy** by reading it back from where it is stored. It must print `backup`:

   ```sh
   nix run ./nix#f10-release-sign -- check --keys "$XDG_RUNTIME_DIR/f10-keys/release-keys.txt" < /path/to/the/copy
   ```

   For a printed copy, type the key at a prompt, as one line. It shows only asterisks, and the key reaches neither the shell's history nor a file:

   ```sh
   systemd-ask-password --timeout=0 "Release key:" | nix run ./nix#f10-release-sign -- check --keys "$XDG_RUNTIME_DIR/f10-keys/release-keys.txt"
   ```

6. **Commit the public keys** and push. The push builds the host files again, as the gateway changed:

   ```sh
   cp "$XDG_RUNTIME_DIR/f10-keys/release-keys.txt" nix/f10-rtc-native/gateway/src/update/release-keys.txt
   ```

7. **Delete the folder.** GitHub never shows the `ci` key again; the backup replaces it if it is lost. If you kept a copy of it, in a password manager say, that copy can leak too, and goes when the key is replaced.

   ```sh
   rm -r "$XDG_RUNTIME_DIR/f10-keys"
   ```

#### First signed nightly

Never re-run a release or promotion run from before the key commit: GitHub runs its old workflow and commit again, which can publish an unsigned release. Start a new run instead.

Wait for the **F10 host files** run of that push, then run `f10-release.yml` by hand (publish on).

1. `Sign gateway` prints `signed <version> with ci`, and `https://dl.f10code.app/releases/v<version>/gateway-release.json` answers. Its `files` name an x86-64 and an ARM64 gateway.
2. **Promote a signed Stable at once:** run `f10-promote.yml` with that `version` ([Operating it](#operating-it)). Nothing from before the keys can go out any more: no older commit, no build in `staging/`, no package in `flatpak/pending/` or `apt/pending/`. Until a signed Stable replaces them, the nightly promotion fails on them. It also updates `install.sh`, which only a promotion does; one from before signed releases installs a gateway without its signature.
3. Install the nightly with `install.sh` on a test machine, x86-64 and ARM64. `~/.f10/gateway/bin/f10-gateway --version` prints the nightly's version, not `build-…`.
4. After the next nightly whose gateway changed, run `f10 update` there. `journalctl --user -u f10code.service` says `gateway <version> works and stays`.

Gateways installed before the first signed release have no key and never update themselves. They need the installer once.

#### Changing the key

A gateway trusts only the keys it was built with, so the new key must reach installed gateways before it signs anything.

1. Make the new key, then add its public key to the list. Releases are still signed with `ci`.

   ```sh
   nix run ./nix#f10-release-sign -- keygen --out "$XDG_RUNTIME_DIR/f10-keys" ci2
   grep -v '^#' "$XDG_RUNTIME_DIR/f10-keys/release-keys.txt" >> nix/f10-rtc-native/gateway/src/update/release-keys.txt
   ```

2. Store `ci2.key` offline and check the copy, as in steps 4 and 5 of the [first setup](#first-setup) (it must print `ci2`). One place is enough, as it is needed only until step 4. Only then push the new list, and delete the folder.
3. Wait for as long as you want to carry hosts that rarely update; those that skip all these releases need the installer. At least until a Stable with the new line was promoted.
4. Replace the secret, then destroy the stored copy. Any listed key may sign, so nothing else changes.

   ```sh
   gh secret set F10_GATEWAY_SIGNING_KEY -R CodeWitchBella/f10code --env f10-release-signing < /path/to/the/copy
   ```

5. Remove the `ci` line once nothing signed with it is left in `staging/`, `flatpak/pending/` and `apt/pending/`: promotion checks against `main`'s list.

   ```sh
   sed -i '/^ci /d' nix/f10-rtc-native/gateway/src/update/release-keys.txt
   ```

A lost backup is replaced the same way with a key named `backup2`, stored in two places for good, and without step 4.

#### If the key leaks

Whoever has it can sign a gateway, but must still get it to a host: through the bucket, or through a compromised server on that host.

1. **Stop the leak.** How did it get out? A push to `main` or a changed workflow means the next key leaks too. Disable both workflows meanwhile, and replace the bucket's access keys if they may be known.

   ```sh
   gh workflow disable f10-release.yml -R CodeWitchBella/f10code
   gh workflow disable f10-promote.yml -R CodeWitchBella/f10code
   ```

2. **Make a new pair** on a trusted computer, and list it instead of `ci`. The list is then `backup`, `ci2` and `backup2`.

   ```sh
   nix run ./nix#f10-release-sign -- keygen --out "$XDG_RUNTIME_DIR/f10-keys" ci2 backup2
   sed -i '/^ci /d' nix/f10-rtc-native/gateway/src/update/release-keys.txt
   grep -v '^#' "$XDG_RUNTIME_DIR/f10-keys/release-keys.txt" >> nix/f10-rtc-native/gateway/src/update/release-keys.txt
   ```

3. **Store both new keys** offline and check every copy, as in steps 4 and 5 of the [first setup](#first-setup), then delete the folder. `ci2` isn't used before step 6.
4. **Sign with `backup`.** Installed gateways trust only `ci` and `backup`. From a stored file, use `< /path/to/the/copy` instead of the prompt:

   ```sh
   systemd-ask-password --timeout=0 "Release key:" | gh secret set F10_GATEWAY_SIGNING_KEY -R CodeWitchBella/f10code --env f10-release-signing
   ```

5. **Release at once.** Push the new list, wait for the **F10 host files** run, and enable the workflows again. Then, all by hand ([Operating it](#operating-it)): publish a nightly and promote that version. Builds staged with the old key are refused from here on.

   ```sh
   gh workflow enable f10-release.yml -R CodeWitchBella/f10code
   gh workflow enable f10-promote.yml -R CodeWitchBella/f10code
   ```

6. **Keep signing with `backup`** until at least one Stable with the new list was promoted and hosts had as long as you would give them when [changing the key](#changing-the-key). A gateway that missed all these releases refuses everything signed with `ci2`, and still trusts the leaked key, until someone runs `install.sh` there. The price is that `backup`, the only good key such hosts know, sits on GitHub meanwhile. If GitHub is where the first one leaked, wait less.
7. **Then switch** the secret to `ci2.key`, as in step 4 of changing the key. `backup` counts as used: remove its line later, as in step 5 there.

There is no revocation. A host gets this release only if its server delivers it, and one that already installed an attacker's gateway needs `install.sh` run in a terminal. Say so in the release notes.

#### By hand

`nix run ./nix#f10-release-sign` makes the keys (`keygen`), signs (`sign`), and checks a release (`verify`) or a stored private key (`check`); it reads private keys on stdin only. `nix build ./nix#f10-gateway-test-trust` is the release gateway trusting [RFC 10073's published test key](../../nix/f10-rtc-native/crypto/tests/rfc10073-vectors.json), to try an update without ours; it is x86-64 only. Never ship it: the flake's `f10-gateway` check and the smoke test fail on one.

### Nix cache

A cold build takes about 25 minutes (the kernel alone 8), and a rerun after a failure starts cold. So `f10-vm-host.yml` reads a binary cache at `https://nix.f10code.app` (the R2 bucket `f10-nix`, public through that custom domain) and, after the build, pushes what it built or fetched from outside cache.nixos.org, signed with `F10_NIX_CACHE_SIGNING_KEY`; the public half is `extra-trusted-public-keys` in the workflow. It pushes after a failed build too, and a failed push never fails the job. A derivation whose inputs are unchanged is substituted, so a change to the gateway doesn't rebuild the kernel, and the flake's checks that passed on the same inputs don't rerun (a notices edit changes the `git+file` checkout they build from, so those still do). A path the cache can't serve is built (`fallback`). Outputs over 1 GiB (the Android SDK) are left out: fetching them costs more than building.

The cache is disposable and holds nothing the published files depend on: anyone can rebuild bit for bit without it (`--option substituters https://cache.nixos.org`). To clean it, empty the bucket (not a lifecycle rule, which would expire a nar before the narinfo that names it). To rotate the key, generate one under a new name (`nix key generate-secret --key-name f10-nix-2`), set the secret, replace the public key in the workflow and empty the bucket. Developers can read the cache by adding the substituter and keys from the workflow to their `nix.conf`.

A faster machine can pre-fill it, signing with its own key (`f10-nix-local-1`, whose public half the workflow also trusts, so CI never needs to sign for it; kept at `~/.config/f10/nix-cache-local.sec`). Run [`scripts/f10-nix-cache-push.sh`](../../scripts/f10-nix-cache-push.sh) `build`: it builds what `f10-vm-host.ts build-x64` and `check` build at this checkout (`f10-vm-host.ts installables`) and pushes what the cache lacks. Without `RCLONE_CONFIG_NIX_*` it uploads with wrangler, signing in through the browser for that run only (`workers:write`, which reaches every R2 bucket in the account; Cloudflare has no narrower scope) and logging out after. A check's inputs include the checkout, so only a run at the same commit reuses it; the files don't.

### Mobile RTC library

The Android app links the static library that [`prebuilt.json`](../../apps/mobile/modules/f10-rtc/prebuilt.json) pins: the `nixInputsHash` it was built from, the sha256 and size of each ABI's `.zst` archive and of the unpacked `.a`, the C header and `NOTICES.txt`. The module's [`CMakeLists.txt`](../../apps/mobile/modules/f10-rtc/android/CMakeLists.txt) reads its sha256s from that file and fails the build on any mismatch, so there is no second hash to edit. `vp run mobile:rtc-native [abi…]` ([`scripts/mobile-rtc-native.ts`](../../scripts/mobile-rtc-native.ts)) puts the pinned library in `modules/f10-rtc/prebuilt/`, downloaded from `deps/<sha256>/` or else built with Nix and checked against the pin; a native Android build from `vp run mobile:install android` runs it first, unless `F10_RTC_NATIVE_DEV` is set.

After a change under `nix/` that changes the library (its Rust code, `Cargo.lock`, the toolchain, the NDK, nixpkgs):

1. Build and test locally: `nix build ./nix#f10-rtc-native-android`.
2. Re-pin: `vp run mobile:rtc-native --pin`, then `vp fmt apps/mobile/modules/f10-rtc/prebuilt.json`. It builds the archives and notices with Nix, rewrites `prebuilt.json` and `NOTICES.txt`, and, when CI has already published that `nixInputsHash`, fails unless its sha256s match the local build (a reproducibility check). Commit both files with the `nix/` change.
3. Push to `main`: **F10 host files** publishes the archives and notices like the other host files. Until it has, `mobile:rtc-native` falls back to the local Nix build. Re-running `--pin` after publishing confirms CI built the same bytes.

`mobile:rtc-native` also refuses when the header or `NOTICES.txt` changed since the pin: re-pin.

For debug builds while working on the library, skip the pin: `nix build ./nix#f10-rtc-native-android --out-link <dir>/result` and set `F10_RTC_NATIVE_DEV=<dir>/result` (or Gradle's `-Pf10RtcNativeDev=`). CMake then links `<result>/lib/<abi>/libf10_rtc_native.a` with `<result>/include`, and release builds refuse it. Rebuild into that out-link after every change and never point it at a store path from an earlier build: an old output's header no longer matches the C++ module, and linking fails with undefined `f10_*` symbols.

## VM root filesystem

Packaged servers don't build the VM image's `rootfs.ext4`; they download the one CI built from their own guest files (`downloadRootfs` in [`guestImage.ts`](../../packages/vm-firecracker/src/guestImage.ts)), from the bucket's `vm/rootfs/<inputsHash>/`: `rootfs.ext4.zst` and `manifest.json`. They check it against the sha256 their bundle carries (`T3CODE_VM_ROOTFS` in [`apps/server/vite.config.ts`](../../apps/server/vite.config.ts)), which the release's jobs take from the manifest once its attestation [checks out](#checking-the-manifest), so the bucket alone can't change what guests run. Servers from before that read the manifest themselves. `<inputsHash>` is the sha256 of the root filesystem's inputs (`rootfsInputsHash`), the hashes of the files in [`packages/vm-firecracker/image`](../../packages/vm-firecracker/image), so a folder is built once per change to that folder and is never replaced. An arm64 image has a folder of its own: its inputs also name the architecture, while x64 keeps the hash it had before arm64 existed. Dev servers and `vp run vm:image` still build locally.

[`f10-vm-rootfs.yml`](../../.github/workflows/f10-vm-rootfs.yml) does it, run by `f10-release.yml` before bundling, so no release names a missing image. One job per architecture builds natively; each skips the build when `manifest.json` already answers, and otherwise runs [`scripts/f10-vm-rootfs.ts`](../../scripts/f10-vm-rootfs.ts) `build`, which is `vp run vm:image`'s build with every timestamp clamped to `SOURCE_DATE_EPOCH`, the commit time of the last commit touching the image folder. With it set, apt installs from snapshot.debian.org as of that time ([`repro-sources-list.sh`](https://github.com/reproducible-containers/repro-sources-list.sh), vendored in the image folder), and the file system's UUID and hash seed come from the inputs hash. The job then builds the image a second time from the first one's manifest and fails unless the two `rootfs.ext4` files are identical. It uploads the manifest last: servers and the skip check both read it as "published". The builds run in a pinned Fedora container, because the runner's Podman and e2fsprogs are too old to clamp timestamps; Podman runs there as root, on vfs storage with chroot isolation.

`manifest.json` is the build's record, so nothing about it is pinned in Git, and it is attested before it goes up: the `rootfs.ext4` and `.zst` sha256s and sizes, the inputs and their hash, `SOURCE_DATE_EPOCH` and the apt snapshot it chose, the base image reference and the digest it resolved to, every installed Debian package and version, the Podman and e2fsprogs versions, the commit, the run's URL, and `builtAt`, when the build ran.

To reproduce a published image, check out the manifest's `commit` and run `node scripts/f10-vm-rootfs.ts build --from-manifest https://dl.f10code.app/vm/rootfs/<inputsHash>/manifest.json --out <dir>`. It builds from the manifest's base image digest and `SOURCE_DATE_EPOCH`, and fails unless `rootfs.ext4` comes out with the manifest's sha256. Other Podman or e2fsprogs versions than the manifest's may write a different file.

`node scripts/f10-vm-rootfs.ts hash --arch <x64|arm64>` prints a checkout's folder name; `build --out <dir>` builds it locally with rootless Podman. To build a published image again, run the workflow by hand with a `ref`; it does nothing when that image is already there. A server that can't download its image shows the failure in VM availability, and its next VM start tries again.

## Retention data

Nothing deletes old releases, `deps/` files or root filesystems yet. So that a cleanup can, each release records what it references:

- `releases/v<version>/artifacts.json`: `version`, `commit`, `publishedAt` (when Nightly's feed first named it), `deps` (every `deps/…` key the build downloads) and `vmRootfs` (its `vm/rootfs/<inputsHash>/` folders, one per architecture; a single string in records from before arm64), `spellcheck` (its `spellcheck/v<version>/` folder; absent in older records) and `architectures` (absent in those records, which are x64 only). Times are ISO 8601 UTC. `f10-release.yml`'s bundle job lists the references from the build's commit (`f10-mirror.ts --list` and `f10-vm-rootfs.ts hash`), and the publish job hands them to the script as the build's `references.txt`; publish refuses a build without one. Promotion adds `promoted.json` beside it, with `promotedAt`. Records from when Stable was a build of its own also have `channel`, and a Stable's `publishedAt` is its promotion. `f10-release.sh status` shows the served releases' records.
- `deps/` and `vm/rootfs/` objects are written once and never replaced, so R2's LastModified is their upload time; they record nothing else.

A collector can keep the releases the feeds name (the Flatpak's too, which can lag behind) plus its rollback window (a release stops being Nightly at the next release's `publishedAt`, and Stable at the next promoted one's `promotedAt`, in version order), add every staged build, and treat the union of their `deps`, `spellcheck` and `vmRootfs` as in use. Anything else under `deps/`, `spellcheck/` or `vm/rootfs/` whose LastModified, and any `releases/v*/` folder no longer served since, is older than N days can go. Releases from before these records have no `artifacts.json`, so nothing they might use is known: until every kept release has one, a collector must not delete under `deps/` or `vm/rootfs/`. `releases/0.1.14-f10.336/`, the AppImages, .debs and blockmaps in releases from before the Flatpak, and the unversioned AppImages at the `releases/` root are outside this scheme.

## Servers

`curl -fsSL https://dl.f10code.app/install.sh | sh` installs the newest Stable server into `~/.f10/runtime/versions/<version>` with an `f10` launcher in `~/.local/bin`, or the newest Nightly with `F10CODE_CHANNEL=nightly` or when that install already follows it; `T3CODE_VERSION=<version>` installs another. `f10 service install` runs it as the `f10code.service` systemd user unit. The command and unit are not upstream's `t3` and `t3code.service`, so both products fit on one machine. Inside each runtime the executable is still named `t3`.

Servers take every release from the feed: `f10 update` reads its track's feed, and a desktop app that updates a paired server sends it to its own version, which the server downloads from `v<version>/` and checks against `SHA256SUMS`. The server's release lookup (`server.getNpmRelease`, which upstream answers from npm's `t3`) reads the feeds too, so no server is ever sent to an upstream release. `T3CODE_RELEASE_BASE_URL` points a server and `install.sh` at another feed.

## Setup

- Five buckets in the EU jurisdiction: `f10code-dl`, behind the custom domain dl.f10code.app, holds every download, and `f10code`, behind f10code.app, holds only the [website](#website), and `f10code-app`, behind app.f10code.app, and `f10code-nightly`, behind nightly.f10code.app, hold the [web app](#hosted-web-app) of Stable and Nightly, and `f10code-ota`, behind ota.f10code.app, holds the [Android app](#android-app)'s updates. A download never goes to the website's and the web app's: no release file may run on the origin of a web app. CI fills an empty `f10code-dl` again by itself, except `install.sh` and Stable, which only a promotion publishes.
- `f10code-dl` has a CORS policy that allows `GET` from `https://f10code.app`: the landing page reads the feeds for the version it shows, and hides Nightly when it can't, and `android/stable/latest.json` for the APK. In the R2 dashboard, the bucket's Settings, CORS Policy, JSON:

  ```json
  [
    {
      "AllowedOrigins": ["https://f10code.app"],
      "AllowedMethods": ["GET"],
      "MaxAgeSeconds": 3600
    }
  ]
  ```

  Check it: this prints `access-control-allow-origin: https://f10code.app`, also while the file is still missing. A `HEAD` request (`curl -I`) gets no such header.

  ```sh
  curl -sS -D - -o /dev/null -H 'Origin: https://f10code.app' https://dl.f10code.app/android/stable/latest.json | grep -i access-control
  ```

- The GitHub environment `f10-release`, limited to the `main` branch, with the secrets `F10_R2_ENDPOINT` (the bucket's S3 API URL without the bucket, `https://<account>.eu.r2.cloudflarestorage.com`), `F10_R2_ACCESS_KEY_ID` and `F10_R2_SECRET_ACCESS_KEY` (an R2 token with Object Read & Write on `f10code-dl` only), `F10_WEBSITE_R2_ACCESS_KEY_ID` and `F10_WEBSITE_R2_SECRET_ACCESS_KEY` (one on `f10code` only, which only `f10-site.yml` uses, so the key that publishes downloads cannot change what f10code.app serves), `F10_STABLE_WEB_R2_ACCESS_KEY_ID` and `F10_STABLE_WEB_R2_SECRET_ACCESS_KEY` (one on `f10code-app` only), `F10_NIGHTLY_WEB_R2_ACCESS_KEY_ID` and `F10_NIGHTLY_WEB_R2_SECRET_ACCESS_KEY` (one on `f10code-nightly` only), `F10_OTA_R2_ACCESS_KEY_ID` and `F10_OTA_R2_SECRET_ACCESS_KEY` (one on `f10code-ota` only), `F10_NIX_CACHE_ENDPOINT` (like `F10_R2_ENDPOINT`, for the `f10-nix` bucket), `F10_NIX_CACHE_ACCESS_KEY_ID` and `F10_NIX_CACHE_SECRET_ACCESS_KEY` (an R2 token with Object Read & Write on that bucket only) and `F10_NIX_CACHE_SIGNING_KEY` ([Nix cache](#nix-cache)), `F10_FLATPAK_GPG_PRIVATE_KEY` ([Flatpak signing key](#flatpak-signing-key)) and `F10_APT_GPG_PRIVATE_KEY` ([Apt signing key](#apt-signing-key)). Scheduled runs only start from the default branch, which is `main`.
- The GitHub environment `f10-release-signing`, limited to the `main` branch, with the secret `F10_GATEWAY_SIGNING_KEY` ([Gateway signing keys](#gateway-signing-keys)).
- The GitHub environment `f10-mobile-signing`, limited to the `main` branch, with the [Android app's keys](#android-keys).
- The GitHub environment `f10-play`, limited to the `main` branch, for [Google Play](#access). It has no secrets.
- The apt key's public part, committed as `packaging/apt/f10code-archive-keyring.asc` ([Apt signing key](#apt-signing-key)).

## Operating it

Both workflows can be run by hand from the Actions tab, or with `gh workflow run`:

- `f10-release.yml` publishes a nightly now and stages it for Stable, as the scheduled run does; `ref` builds another commit, and `publish: false` only builds, to try a change to the build.
- `f10-promote.yml` with `action: status` lists the published versions and staged builds. `hold` keeps a staged build from being promoted, for one found broken during its week as Nightly; `unhold` releases it. `promote` with a `version` promotes that staged build at once, for a fix that cannot wait.

A failed publish can simply run again: a version folder is unreachable until a feed names it, so overwriting it is safe. Publishing or staging a version that already is does nothing, so a failed job can be re-run. A promotion that failed after the feed moved is finished by promoting the same version again, by name.

To rehearse feed changes without R2, point the script at a local directory: `F10_FEED=$dir scripts/f10-release.sh publish <build-dir> <version> <sha>`, with build artifacts from `gh run download` and a `references.txt` written as the bundle job does. `prepare` and then `stage` put it up for `promote`. A local feed is promoted without the [attestation check](#staged-builds). Serving `$dir` (for example `python3 -m http.server 48231`) and building with `T3CODE_DESKTOP_UPDATE_URL=http://127.0.0.1:48231/releases` rehearses an update; a test server takes the same feed through `T3CODE_RELEASE_BASE_URL`. The Flatpak finds no update there until `F10_FEED=$dir F10_SITE_URL=http://127.0.0.1:48231 scripts/f10-flatpak.sh publish <flatpak-builds-dir> <version> nightly`, with a throwaway `F10_FLATPAK_GPG_PRIVATE_KEY`, has written its repository and feed; it installs from the remote it came from, so install the test copy from that repository (below). Run test builds with a throwaway `HOME`; the app's data (`~/.f10`, `~/.config/f10code`) follows it.

To rehearse the Flatpak's update, take both versions from release runs whose `sign` job ran. A gateway's signed description names one version and one commit, and `publish` refuses a build without it. For each, at that run's commit:

1. Download the run's `gateway-release` artifact into `signed/` and its server archive (`cli-linux-<arch>`).
2. Build the unpacked app under the run's version with the `T3CODE_DESKTOP_UPDATE_URL` above.
3. Run `scripts/f10-flatpak.sh build <unpacked.tar> <server-archive> <flatpak-builds-dir>/f10code.tar signed <version>`.

Quit the installed F10 Code before you start the test copy: they have the same app id, and with it one runtime folder and one VM helper, whatever `HOME` is. Then use the throwaway `HOME` for every `flatpak` command, not only `flatpak run`: `remote-add` and `install` write to the user installation in it, and would otherwise change your own. The app's data is in `~/.var/app/app.f10code.F10Code` of that `HOME`.

```sh
export HOME="$(mktemp -d ~/.cache/f10-rehearsal.XXXXXX)"
unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_STATE_HOME
flatpak remote-add --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak remote-add --user f10code-test http://127.0.0.1:48231/flatpak/f10code.flatpakrepo
flatpak install --user f10code-test app.f10code.F10Code//nightly
flatpak run --user app.f10code.F10Code//nightly
```

## Pulling a bad release

Installed copies never downgrade. Hold the staged builds that carry the problem and fix forward with a higher version. To stop copies that have not updated yet until then:

- **Servers:** re-upload the previous release's feed files to `releases/`, with `Cache-Control: no-cache` as `f10-release.sh` sets it: `latest-linux.yml` and `latest-linux-arm64.yml` for Stable, `nightly-linux.yml` and `nightly-linux-arm64.yml` for Nightly.
- **The Flatpak:** delete its feeds from `releases/`: `flatpak-latest-linux.yml` and `flatpak-latest-linux-arm64.yml` for Stable, `flatpak-nightly-linux.yml` and `flatpak-nightly-linux-arm64.yml` for Nightly. For Stable, also delete `flatpak/pending/v<bad version>/` if it is there: a promoted Flatpak whose publish failed waits in it, and `hold` doesn't stop the next scheduled promotion from publishing it. A missing feed means no update. Don't restore the previous version there: Flatpak installs the newest build in the repository whatever the feed names, so older copies would be offered the previous version and get the bad one. The next publish writes the feeds again.

Until that publish, don't run the bad release's or an older one's jobs again. The bad one's `publish` and `flatpak_publish` put its feeds back. The feed is also what tells `f10-flatpak.sh publish` that a newer version is out, so without it an old `flatpak_publish` puts its old build on the branch.

Deleting the feeds only stops the app from offering the build: a plain `flatpak update` still gets it from the repository.

## Hosted web app

https://app.f10code.app (Stable) and https://nightly.f10code.app are where new installs' pairing links open. Both serve the same build of `apps/web`, made with `VITE_HOSTED_APP_CHANNEL` set, and it tells its track from its address: it pairs only through `ntfy.f10code.app`, and carries a content security policy whose script hashes belong to that build. Each release publishes it to Nightly's address with [`f10-web.sh`](../../scripts/f10-web.sh), after the release itself, and stages it as `staging/v<version>/web/web.tar`; promotion copies it to `web/pending/v<version>/`, and `f10-promote.yml`'s next step publishes it to the bucket `f10code-app`. If that fails, the next promotion run tries again.

Whoever can write a bucket can act as every device paired in a browser there, so its key does nothing else, and the bucket holds nothing but the site. Files under `assets/` are never deleted: a tab open since before a release still loads them.

R2 serves files as they are, so rules in the Cloudflare dashboard do the rest. Publishing fails when the app's page or the framing header isn't served as they should:

- URL rewrite, f10code.app: `/` to `/index.html`.
- URL rewrite, app.f10code.app and nightly.f10code.app: everything but their files to `/index.html`. A project's page can have a dot in its address, so only a top-level path with an extension is a file:

  ```
  http.host in {"app.f10code.app" "nightly.f10code.app"}
  and not starts_with(http.request.uri.path, "/assets/")
  and not starts_with(http.request.uri.path, "/__f10/")
  and not starts_with(http.request.uri.path, "/.well-known/")
  and (http.request.uri.path.extension eq "" or http.request.uri.path wildcard "/*/*")
  ```

  `/.well-known/assetlinks.json` names the Android app that may open links to these hosts. `f10-site.yml` uploads it from `vm-fork/app-links`, outside the web app's builds. The released app claims `/pair` there and nothing else ([`app.config.ts`](../../apps/mobile/app.config.ts)); every other page, guest links included, stays in the browser. Android checks the file when it installs or updates the app, and while a host doesn't serve it, links open in the browser.

- Response headers against framing, which a page can't set for itself: `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` on app.f10code.app and nightly.f10code.app, `frame-ancestors 'self'` and `SAMEORIGIN` on f10code.app, whose landing page frames its own `img/app.html`.
- Response headers, all three hosts: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and `Strict-Transport-Security: max-age=31536000`.

## Android app

There is one app, "F10 Code" (`app.f10code.mobile`), for arm64 phones. Every release publishes its JavaScript as a signed OTA update ([expo-updates](https://docs.expo.dev/technical-specs/expo-updates-1/)), and an APK only when the native side changed. Nightly and Stable are the same app: the track is which update it takes, which it asks for with the `expo-channel-name` header. [`f10-mobile.ts`](../../scripts/f10-mobile.ts) builds it, and [`f10-mobile-release.sh`](../../scripts/f10-mobile-release.sh) signs and publishes it. The same app goes on [Google Play](#google-play). There is no iOS app yet.

An update runs only in an APK with the same runtime version, a hash of everything native. A phone whose APK has another one gets no more updates until it installs the new APK. The app offers that APK itself, except when Google Play installed it: Play forbids that, so there a new native build arrives only through Play.

### Layout

On ota.f10code.app (bucket `f10code-ota`):

- `android/updates/<runtime>/manifest` is Stable's newest update, and `android/updates/<runtime>/nightly/manifest` Nightly's. Both are static `multipart/mixed` files, so their stored `Content-Type` names the boundary, `f10-mobile-update`.
- `assets/<sha256>`: the files updates name. Never replaced or deleted.

On dl.f10code.app (bucket `f10code-dl`):

- `android/apk/v<version>/F10-Code-<version>-arm64.apk`.
- `android/nightly/latest.json` and `android/stable/latest.json`: the APK each track is offered.
- `android/apk/latest.json`: the newest APK built, offered or not. Only the next build reads it, to decide whether it needs an APK.

R2 can't choose a file by header, so a URL rewrite rule in the Cloudflare dashboard does, on the free plan too (Rules, Create rule, URL Rewrite Rule). Without it everyone gets Stable. Custom filter expression:

```
http.host eq "ota.f10code.app"
and http.request.uri.path wildcard "/android/updates/*/manifest"
and not ends_with(http.request.uri.path, "/nightly/manifest")
and any(http.request.headers["expo-channel-name"][*] eq "nightly")
```

Path: Rewrite to, Dynamic. Query: Preserve.

```
wildcard_replace(http.request.uri.path, "/android/updates/*/manifest", "/android/updates/${1}/nightly/manifest")
```

Phones refuse every update whose response has no `expo-protocol-version` header, with "Legacy manifests are no longer supported", and R2 can't send one. A second rule adds it (Rules, Create rule, Response Header Transform Rule): for `http.host eq "ota.f10code.app"`, set static `expo-protocol-version` to `1`.

### Pipeline

- `mobile_build` runs dependencies' code and Gradle, so it has no secrets, and what it builds is unsigned. `mobile_sign` has the keys, installs nothing and runs only code of a commit on `main`. It checks that the APK is a release build of our app with the update's runtime version. It can't tell whether a dependency tampered with the build.
- With each APK, the same Gradle run builds the app as a bundle (`.aab`) for Google Play, and `mobile_sign` checks and signs that too. A bundle that fails holds back the app, because the next build would find its APK published and make neither. The bundle never reaches a bucket.
- `mobile_sign` signs two manifests, one per track, which differ only in the update's ID and, by a millisecond, its creation time. expo-updates stores an update with the headers it was first fetched with and doesn't change them when the same ID comes back on the other track, so a phone that switched tracks would never start it. It also refuses a second update with the same creation time.
- `mobile_publish` runs after the nightly. It uploads every file before the one that names it: assets, APK, Nightly's manifest, then the `latest.json` files. So a run that stopped halfway can be repeated. It then stages Stable's signed manifest, its version and its APK's `latest.json` as `staging/v<version>/mobile/`, and last checks that each track gets its own manifest, with that header. That check failing alone means a Cloudflare rule: everything is published and staged.
- Promotion copies those files to `mobile/pending/v<version>/`, and `f10-promote.yml`'s Android step publishes them to Stable, without needing the signing key. If that fails, the next promotion run tries again. Holds and promotion by name include the app. A build staged without one is promoted without it.
- Nothing goes back: publishing refuses a version that isn't the current nightly, and a manifest older than the published one. Only a 404 counts as "no APK yet"; any other failure stops the job.

Nothing waits for these jobs, so a failure never holds back the rest of a release. Re-run the failed job, or leave it to the next nightly. Only [`mobile_play`](#google-play) is not made up for by the next nightly. They are skipped with a notice while the certificates, the signing keys or the `F10_OTA_R2_*` secrets are missing.

A new APK is offered to Nightly's phones with the nightly that built it, and to Stable's at promotion. To offer it to nobody before promotion, set `offer_new_apk_to_nightly=false` in `f10-mobile-release.sh`; promotion then offers it to both.

### First release

1. Create the bucket `f10code-ota` (EU), give it the custom domain ota.f10code.app, and keep its r2.dev address off. Add both rules above.
2. Create an R2 API token with Object Read & Write on `f10code-ota` only, and store it as `F10_OTA_R2_ACCESS_KEY_ID` and `F10_OTA_R2_SECRET_ACCESS_KEY` in the environment `f10-release`.
3. Make the [keys](#android-keys), then commit both certificates to `apps/mobile/certs/`.
4. Run `f10-release.yml` by hand. It builds the first APK and offers it to Nightly.
5. Stable has neither an APK nor an update until a build with the app is promoted. Wait a week, or run `f10-promote.yml` with that `version` once the whole release run is done. That promotes the server, Flatpak, .debs and web app of that version too.

### Google Play

[`f10-play.sh`](../../scripts/f10-play.sh) puts the app on Google Play. `f10-release.yml` releases each new bundle to internal testing once its nightly is out. `f10-promote.yml` releases the build Stable offers to closed testing, unless that has it or a newer one. Every promotion run compares the two, so a failed one is made up for by the next. Nothing waits for these jobs.

**Closed testing** is the track Play Console calls Closed testing - Alpha and the API `alpha`. Its testers are the members of the Google Group [f10code-testers](https://groups.google.com/g/f10code-testers), which anyone may join, and [f10code.app/#google-play](https://f10code.app/#google-play) tells them how.

**Production** is closed to the app until [12 testers have stayed in the closed test for 14 days](https://support.google.com/googleplay/android-developer/answer/14151465) and Google has granted access; until then the API answers `Precondition check failed`. After that, have `f10-promote.yml` run `f10-play.sh draft` too, which makes Stable's build a draft on production. To release a draft, install that version from a testing track on a phone, then review the draft in Play Console and start its rollout.

A job's commit [sends everything saved in Play Console for review](https://developers.google.com/android-publisher/concurrency-considerations), not only its own change. The jobs stop if production has a release that is saved but not sent, but they don't check for other saved changes: the store listing, app content, the testing tracks. **So send or discard what you save there right away**, or the next nightly may send it. Once the app is live, turn on [managed publishing](https://support.google.com/googleplay/android-developer/answer/9859654): approved changes then wait for you. It doesn't cover internal testing.

The jobs also stop, and change nothing, while:

- Google reviews something, since a commit would cancel that review.
- a track has something a person made. On production that is any draft except an untouched one named `<version> from CI`, which a newer one replaces. On the testing tracks it is any draft, halted or partial release. Release or discard it, or resume a halted one.

The promotion job then ends with a notice, and the next promotion run looks again. The internal testing job fails, and nothing tries again by itself: re-run it, or [upload the bundle by hand](#first-upload).

Version codes only go up: Play takes each one once, and phones never go back to a lower one. JavaScript changes reach Play's installs as OTA updates, so most releases have no bundle.

#### First upload

The API can't add the first bundle, and takes only drafts until Google has published the app. A job that can't go on for one of these reasons ends with a notice.

1. `gh run download -R CodeWitchBella/f10code -n play-bundle-<version>`, with the newest published version that has one. Runs keep the bundle for 90 days, for any GitHub user.
2. In Play Console, create a release on internal testing with it, under the app signing key [below](#android-keys), and finish the app's setup.

A bundle that a job couldn't upload goes on internal testing the same way. If internal testing has a newer one by then, add the bundle to a release on closed testing instead.

#### Access

There is no key. Google accepts GitHub's identity token for a job in this repository, on `main`, in the environment `f10-play`, from `f10-release.yml` or `f10-promote.yml`. **Renaming any of these breaks the jobs** until the provider's condition is changed too.

- Google Cloud project `f10code-play`: the Google Play Android Developer API, a workload identity provider with that condition, and a service account that it may act as.
- Play Console, Users and permissions: the service account, for this app only, may view app information and release to testing tracks and to production. It needs the last one for drafts too, so only the script keeps it from starting a rollout.
- GitHub environment `f10-play`, for `main` only: the variables `F10_PLAY_IDENTITY_PROVIDER` (`projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`) and `F10_PLAY_SERVICE_ACCOUNT` (its email address).

### Android keys

Both are only in `f10-mobile-signing` and in offline backups. The setup script (`f10-mobile/setup-mobile-keys.sh` in the private spec repository) creates the environment and the keys, and checks the backups.

- **APK key** (`F10_MOBILE_KEYSTORE_BASE64`, a PKCS12 keystore with the alias `f10code`, and `F10_MOBILE_KEYSTORE_PASSWORD`): RSA 4096, valid for 50 years. Android takes an update of the app only if the same key signed it. Its certificate is `apps/mobile/certs/f10-apk.pem`.
- **OTA key** (`F10_MOBILE_OTA_PRIVATE_KEY`): RSA 4096. Each APK contains its certificate, `apps/mobile/certs/f10-ota.pem`, and takes only updates signed with it.

When enrolling in Play App Signing, supply this APK key instead of letting Google generate one, or a Play install and one from dl.f10code.app can't update each other. Google generates one for a new app by default, and [the key can only be changed](https://support.google.com/googleplay/android-developer/answer/9842756) before the first release to open testing or production. The same key signs uploads: CI needs it for the APKs on dl.f10code.app anyway, so a separate upload key would protect little. Android developer verification registers the package name with the same certificate's SHA-256.

If one is lost, restore it from the backup. If the backup is gone too, or the key leaked:

- **APK key lost:** installed apps can never be updated again by APK. Users have to uninstall, install the app signed with a new key, and pair again. Updates still reach the runtime versions already out.
- **APK key leaked:** whoever has it can sign an app that installs over ours, but must still get it to a phone. Replacing the key costs users the same reinstall.
- **OTA key lost or leaked:** make a new key and certificate, set the secret, and commit the certificate with a native change, so that the next release builds an APK. Installed apps get no updates until they install it. After a leak, also replace the `f10code-ota` token: older APKs keep trusting the old key, and whoever can write the bucket too can run code in them.

### Withdrawing an update

Putting an older manifest back does nothing: a phone keeps the newest update it has. First hold the staged builds that carry the problem.

- **Newer update:** fix or revert the change on `main` and run `f10-release.yml` by hand. For Stable, then promote that version by name.
- **Rollback:** `f10-mobile-rollback.yml` with the track and the runtime version signs an order to go back to the update inside the APK, which can be much older. The next newer update replaces it. On Stable, that must be one built after the rollback: promotion skips the staged ones from before, with a warning.

A bad APK can't be withdrawn from phones that have it. Release a fixed one, with a higher version code.

## Website

f10code.app is static files in the bucket `f10code`: the landing page, [`vm-fork/site/index.html`](../../vm-fork/site/index.html), which R2 serves for `/`, and [`legal.html`](../../vm-fork/site/legal.html), [`differences.html`](../../vm-fork/site/differences.html), [`isolation.html`](../../vm-fork/site/isolation.html), [`interface.html`](../../vm-fork/site/interface.html) and [`remote.html`](../../vm-fork/site/remote.html), stored without the extension so they are served at `/legal`, `/differences`, `/isolation`, `/interface` and `/remote`, and what the landing page embeds, [`vm-fork/site/img`](../../vm-fork/site/img), at `/img/`. [`schema/f10code.json`](../../vm-fork/site/schema/f10code.json), the JSON Schema that editors read for a project's `.f10code.yaml`, is generated: a test in [`f10ProjectFile.test.ts`](../../packages/shared/src/f10ProjectFile.test.ts) fails when it is stale and says how to write it again. `img/app.html` there is generated: the app's own HTML and CSS, saved from a staged thread and shown in a frame in place of a screenshot. [`f10-site.yml`](../../.github/workflows/f10-site.yml) publishes them on every push to `main` that changes them, and by hand from the Actions tab. Promotion doesn't touch the site, so it can run a week or more ahead of the Stable build it links to: when a page describes something Stable doesn't have yet, say so on the page or push that change after the promotion.
