# F10 Code release runbook

F10 Code (this fork) releases the x86_64 Linux AppImage from a maintainer's machine with [`scripts/f10-release.sh`](../../scripts/f10-release.sh). Upstream's CI flow is in [03_release.md](./03_release.md); none of it runs for F10.

## Versions

Releases are `<upstream>-f10.N`: the last stable upstream tag (`vX.Y.Z`) reachable from `HEAD`, plus the number of commits since it, as `git describe` counts them. For example, `v0.1.14-334-g…` releases as `0.1.14-f10.334`. electron-updater compares semver and never downgrades, so each release must be higher than the published one; the script refuses anything else. N grows with every fork commit and every upstream commit a rebase brings in. It restarts when a rebase reaches a newer stable tag, and the base version rises then. Nightly tags would not work: several share one base version, so a rebase onto a newer nightly would lower N. Squashing fork commits without a rebase lowers N too; the guard catches that, and `--version` overrides. The app treats these versions as Stable because only `-nightly.`/`-preview.` suffixes select another track.

The release is recorded only in the tag `f10/v<version>`; the build writes it into the package manifests and then restores them, so release commits never conflict with upstream. The tag is not `v*` because that pattern starts upstream's `release.yml` on the fork.

## Feed layout

The build bakes `https://f10code.app/releases` into the app (`T3CODE_DESKTOP_UPDATE_URL`), so this layout can never move for installed copies. The R2 bucket serves it from `releases/`:

- `latest-linux.yml`: the feed, uploaded last with `Cache-Control: no-cache`.
- `<version>/`: each release's AppImage, .deb and blockmaps, immutable once uploaded.
- `F10-Code-x86_64.AppImage`: the latest AppImage, the download link for new installs.

Clients keep the AppImage's file name because it has no version, so an update replaces the file in place.

## Prerequisites

- `podman`, `rclone`, `node`, and a remote named `fork`. The build runs in Ubuntu 24.04 to stay under the glibc ceiling in [`scripts/linux-glibc.ts`](../../scripts/linux-glibc.ts); a Fedora-hosted build links native modules against a newer glibc and fails that check. Podman volumes `f10code-release-home` and `f10code-release-cargo` hold its caches.
- The bucket `f10code` (override with `F10_R2_BUCKET`), with f10code.app attached as its custom domain. Set `F10_R2_ENDPOINT` to the bucket's S3 API URL without the bucket name. The bucket is in the EU jurisdiction, so the URL has the form `https://<account>.eu.r2.cloudflarestorage.com`.
- An R2 API token with Object Read & Write on the bucket, in `F10_R2_ACCESS_KEY_ID` and `F10_R2_SECRET_ACCESS_KEY`. The script hands them to rclone through its environment; never write them into a file in the repository.

## Cutting a release

From a clean checkout of the commit to ship:

```sh
scripts/f10-release.sh
```

It refuses a version that is not higher than the published one, builds from a clean checkout of `HEAD`, uploads, checks that `https://f10code.app/releases/latest-linux.yml` serves the new version, and pushes the tag to `fork`. After a failed upload, rerun it with `--version <version> --skip-build` to publish the existing `release/f10-<version>` again; the version folder is unreachable until the feed names it, so overwriting it is safe.

To rehearse an update without R2, build two versions against a local feed and serve its parent directory, for example with `python3 -m http.server 48231`:

```sh
scripts/f10-release.sh --version 0.1.14-f10.9 --feed-url http://127.0.0.1:48231/releases \
  --dest "$feed/releases" --out "$tmp/n" --no-tag
```

Run test builds with a throwaway `HOME`; the app's data (`~/.f10`, `~/.config/f10code`) follows it.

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
