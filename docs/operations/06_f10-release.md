# F10 Code release runbook

F10 Code (this fork) releases the x86_64 Linux AppImage and the matching headless server archive from a maintainer's machine with [`scripts/f10-release.sh`](../../scripts/f10-release.sh). Upstream's CI flow is in [03_release.md](./03_release.md); none of it runs for F10.

## Versions

Releases are `<upstream>-f10.N`: the last stable upstream tag (`vX.Y.Z`) reachable from `HEAD`, plus the number of commits since it, as `git describe` counts them. For example, `v0.1.14-334-g…` releases as `0.1.14-f10.334`. electron-updater compares semver and never downgrades, so each release must be higher than the published one; the script refuses anything else. N grows with every fork commit and every upstream commit a rebase brings in. It restarts when a rebase reaches a newer stable tag, and the base version rises then. Nightly tags would not work: several share one base version, so a rebase onto a newer nightly would lower N. Squashing fork commits without a rebase lowers N too; the guard catches that, and `--version` overrides. The app treats these versions as Stable because only `-nightly.`/`-preview.` suffixes select another track.

The release is recorded only in the tag `f10/v<version>`; the build writes it into the package manifests and then restores them, so release commits never conflict with upstream. The tag is not `v*` because that pattern starts upstream's `release.yml` on the fork.

## Feed layout

The build bakes `https://f10code.app/releases` into the app (`T3CODE_DESKTOP_UPDATE_URL`) and the server (`RELEASE_FEED_URL` in [`distribution.ts`](../../packages/shared/src/distribution.ts)), so this layout can never move for installed copies. The R2 bucket serves it from `releases/`:

- `latest-linux.yml`: the feed, uploaded with `Cache-Control: no-cache` after every file it names. Its `version` is the newest release for desktop apps and servers alike.
- `v<version>/`: each release's AppImage, .deb, blockmaps, server archive `t3-<version>-linux-x64.tar.gz` and its `SHA256SUMS`, immutable once uploaded. This is upstream's release-download layout, so the server's download, checksum and update-mirror code works unchanged. `0.1.14-f10.336`, the first release, predates the server and sits in `0.1.14-f10.336/`.
- `F10-Code-x86_64.AppImage`: the latest AppImage, the download link for new installs.

Clients keep the AppImage's file name because it has no version, so an update replaces the file in place.

The bucket root also serves [`install.sh`](../../scripts/f10-install.sh), which each release uploads after the feed.

## Servers

`curl -fsSL https://f10code.app/install.sh | sh` installs the server into `~/.f10/runtime/versions/<version>` with an `f10` launcher in `~/.local/bin`; `f10 service install` runs it as the `f10code.service` systemd user unit. The command and unit are not upstream's `t3` and `t3code.service`, so both products fit on one machine. Inside each runtime the executable is still named `t3`.

Servers take every release from the feed: `f10 update` reads `latest-linux.yml`, and a desktop app that updates a paired server sends it to its own version, which the server downloads from `v<version>/` and checks against `SHA256SUMS`. The server's release lookup (`server.getNpmRelease`, which upstream answers from npm's `t3`) reads the feed too, so no server is ever sent to an upstream release. `T3CODE_RELEASE_BASE_URL` points a server and `install.sh` at another feed. There is no linux-arm64 build yet; `install.sh` says so when the feed has no `latest-linux-arm64.yml`.

## Prerequisites

- `podman`, `rclone`, `node`, and a remote named `fork`. The build runs in Ubuntu 24.04 to stay under the glibc ceiling in [`scripts/linux-glibc.ts`](../../scripts/linux-glibc.ts); a Fedora-hosted build links native modules against a newer glibc and fails that check. Podman volumes `f10code-release-home` and `f10code-release-cargo` hold its caches.
- The bucket `f10code` (override with `F10_R2_BUCKET`), with f10code.app attached as its custom domain. Set `F10_R2_ENDPOINT` to the bucket's S3 API URL without the bucket name. The bucket is in the EU jurisdiction, so the URL has the form `https://<account>.eu.r2.cloudflarestorage.com`.
- An R2 API token with Object Read & Write on the bucket, in `F10_R2_ACCESS_KEY_ID` and `F10_R2_SECRET_ACCESS_KEY`. The script hands them to rclone through its environment; never write them into a file in the repository.

## Cutting a release

From a clean checkout of the commit to ship:

```sh
scripts/f10-release.sh
```

It refuses a version that is not higher than the published one, builds the AppImage and the server archive from a clean checkout of `HEAD` and smoke-tests the archive, uploads, checks that `https://f10code.app/releases/latest-linux.yml` serves the new version and that its files and `install.sh` are reachable, and pushes the tag to `fork`. After a failed upload, rerun it with `--version <version> --skip-build` to publish the existing `release/f10-<version>` again; the version folder is unreachable until the feed names it, so overwriting it is safe.

To rehearse an update without R2, build two versions against a local feed and serve its parent directory, for example with `python3 -m http.server 48231`:

```sh
scripts/f10-release.sh --version 0.1.14-f10.9 --feed-url http://127.0.0.1:48231/releases \
  --dest "$feed/releases" --out "$tmp/n" --no-tag
```

Run test builds with a throwaway `HOME`; the app's data (`~/.f10`, `~/.config/f10code`) follows it. A test server takes the local feed from the environment, for example `curl -fsSL http://<host>:48231/install.sh | T3CODE_RELEASE_BASE_URL=http://<host>:48231/releases sh`, and keeps it for updates when the service's environment sets it too (`systemctl --user edit f10code.service`). A systemd-enabled container (`podman run --systemd=always` on an Ubuntu image with `systemd` and a lingering user) stands in for a VPS.

## Pulling a bad release

Installed copies never downgrade. Fix forward with a higher version, or re-upload the previous release's `latest-linux.yml` to stop copies that have not updated yet.

## Website

f10code.app's landing page is [`vm-fork/site/index.html`](../../vm-fork/site/index.html), one static file at the bucket root; R2 serves it for `/`. Upload it by hand after committing a change (the pre-commit formatter rewrites it). It is not versioned, so keep its cache short:

```sh
export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
  RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
  RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
  RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
rclone copyto --ignore-times --header-upload "Cache-Control: public, max-age=300" \
  vm-fork/site/index.html r2:f10code/index.html
```
