#!/usr/bin/env bash
# Signs and publishes the Android app that scripts/f10-mobile.ts builds: an OTA update with every
# release, and an APK when the native side changed. Of that APK's bundle for Google Play it only
# signs: scripts/f10-play.sh uploads that. CI runs this from f10-release.yml,
# f10-promote.yml and f10-mobile-rollback.yml.
# Runbook: docs/operations/06_f10-release.md#android-app.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/f10-mobile-release.sh <command>

  plan <version> <runtime>          Print apk=true when no APK with that runtime version is the newest
  sign <build> <version> <runtime> <out>
                                    Sign a build's update for each track, and its APK if it has one,
                                    with the APK's bundle for Google Play in <out>/play
  publish <signed> <version>        Publish it to Nightly, and put what to stage in <signed>/staged
  stage <dir> <version>             Stage <signed>/staged for f10-release.sh promote
  publish-pending                   Publish the newest promoted build to Stable
  check-tracks <runtime>            Check that ota.f10code.app serves each track its own manifest
  sign-rollback <runtime> <out>     Sign an order to go back to the update inside the APK
  publish-rollback <dir> <runtime> <nightly|stable>

sign needs F10_MOBILE_OTA_PRIVATE_KEY_FILE, and for an APK F10_MOBILE_KEYSTORE_FILE,
F10_MOBILE_KEYSTORE_PASSWORD, ANDROID_HOME and a JDK. The certificates of both keys are in
apps/mobile/certs.

F10_FEED is the release bucket's root (default r2:f10code-dl) and F10_OTA_FEED the update bucket's
(default ota:f10code-ota); local directories serve as test feeds. Both need F10_R2_ENDPOINT, the
first F10_R2_ACCESS_KEY_ID and F10_R2_SECRET_ACCESS_KEY, the second F10_OTA_R2_ACCESS_KEY_ID and
F10_OTA_R2_SECRET_ACCESS_KEY. F10_SITE_URL and F10_OTA_URL are where they are served.
USAGE
}

# Whether a new APK is offered to phones on Nightly with the nightly that built it. With false,
# nobody is offered it before promotion, which then offers it to both tracks.
offer_new_apk_to_nightly=true

feed="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code-dl}}"
feed="${feed%/}"
ota_feed="${F10_OTA_FEED:-ota:f10code-ota}"
ota_feed="${ota_feed%/}"
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
ota_url="${F10_OTA_URL:-https://ota.f10code.app}"
package=app.f10code.mobile
certs="$(dirname "$0")/../apps/mobile/certs"
immutable="Cache-Control: public, max-age=31536000, immutable"
# An update's manifest is a static file, so its Content-Type has to name its boundary.
boundary=f10-mobile-update
manifest_type="multipart/mixed; boundary=$boundary"
# The newest APK built, offered or not. Only this script reads it.
newest_apk=android/apk/latest.json

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

use_feed() {
  if [[ "$feed" == r2:* ]]; then
    : "${F10_R2_ENDPOINT:?}" "${F10_R2_ACCESS_KEY_ID:?}" "${F10_R2_SECRET_ACCESS_KEY:?}"
    # rclone reads its remotes from the environment, so keys never reach argv or a config file.
    export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
      RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
      RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
  fi
  rclone lsf --max-depth 1 "$feed/" >/dev/null || die "cannot list $feed; check the R2 endpoint and keys"
}

use_ota_feed() {
  if [[ "$ota_feed" == ota:* ]]; then
    : "${F10_R2_ENDPOINT:?}" "${F10_OTA_R2_ACCESS_KEY_ID:?}" "${F10_OTA_R2_SECRET_ACCESS_KEY:?}"
    export RCLONE_CONFIG_OTA_TYPE=s3 RCLONE_CONFIG_OTA_PROVIDER=Cloudflare RCLONE_CONFIG_OTA_NO_CHECK_BUCKET=true \
      RCLONE_CONFIG_OTA_ENDPOINT="$F10_R2_ENDPOINT" \
      RCLONE_CONFIG_OTA_ACCESS_KEY_ID="$F10_OTA_R2_ACCESS_KEY_ID" \
      RCLONE_CONFIG_OTA_SECRET_ACCESS_KEY="$F10_OTA_R2_SECRET_ACCESS_KEY"
  fi
  rclone lsf --max-depth 1 "$ota_feed/" >/dev/null || die "cannot list $ota_feed; check the R2 endpoint and keys"
}

check_version() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+-f10\.[0-9]+$ ]] || die "$1 is not a release version"; }
check_runtime() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "'$1' is not a runtime version"; }
newer_than() { [[ "$1" != "$2" && "$(printf '%s\n%s\n' "${1/-f10/}" "${2/-f10/}" | sort -V | tail -1)" == "${1/-f10/}" ]]; }
sha256() { sha256sum "$1" | cut -d' ' -f1; }

# Only a 404 means that there is no such file. Anything else but a 200 stops the run: taking it for
# "none" would build an APK nobody needs, or pass an older release off as newer.
fetch() {
  local url="$1" out="$2" status
  shift 2
  status="$(curl -sS --retry 3 -H 'Cache-Control: no-cache' "$@" -o "$out" -w '%{http_code}' "$url")" ||
    die "$url can't be fetched"
  case "$status" in
    200) ;;
    404) return 1 ;;
    *) die "$url answered HTTP $status" ;;
  esac
}

fetch_latest() {
  fetch "$site_url/$1" "$2" || return 1
  jq -e '(.version | strings) and (.versionCode | numbers) and (.runtimeVersion | strings)
    and (.url | strings) and (.sha256 | strings) and (.size | numbers)' "$2" >/dev/null ||
    die "$site_url/$1 does not describe an APK"
}

check_served() {
  local url="$1" file="$2" type="$3" out="$work/served" served
  fetch "$url" "$out" -D "$work/headers" || die "$url is not there"
  cmp -s "$out" "$file" || die "$url does not serve what was uploaded"
  served="$(sed -nE 's/^content-type: *(.*[^[:space:]])[[:space:]]*$/\1/Ip' "$work/headers" | tail -1)"
  [[ "$served" == "$type" ]] || die "$url is served as '$served', not '$type'"
}

# The signed bytes of a manifest file, which write_manifest wrote.
manifest_body() { sed -e '1,/^\r$/d' -e "/^--$boundary--/d" "$1"; }

commit_time() {
  local at
  at="$(manifest_body "$1" | jq -er '.createdAt // .parameters.commitTime')" || die "$1 has no commit time"
  date -u -d "$at" +%s%3N || die "$1 has no commit time"
}

write_manifest() {
  local part="$1" body="$2" out="$3" signature
  : "${F10_MOBILE_OTA_PRIVATE_KEY_FILE:?}"
  [[ "$(openssl pkey -in "$F10_MOBILE_OTA_PRIVATE_KEY_FILE" -pubout)" == "$(openssl x509 -in "$certs/f10-ota.pem" -noout -pubkey)" ]] ||
    die "the OTA key is not the one of apps/mobile/certs/f10-ota.pem"
  ! grep -qF -- "--$boundary" "$body" || die "$body contains the boundary"
  signature="$(openssl dgst -sha256 -sign "$F10_MOBILE_OTA_PRIVATE_KEY_FILE" "$body" | base64 -w0)"
  {
    printf -- '--%s\r\n' "$boundary"
    printf 'content-disposition: form-data; name="%s"\r\n' "$part"
    printf 'content-type: application/json; charset=utf-8\r\n'
    printf 'expo-signature: sig="%s", keyid="main", alg="rsa-v1_5-sha256"\r\n\r\n' "$signature"
    cat "$body"
    printf '\r\n--%s--\r\n' "$boundary"
  } >"$out"
}

# Uploads a manifest unless the served one is newer (returns 1). A phone keeps the newest it has, so
# an older one would only hold back phones that are behind.
put_manifest() {
  local file="$1" path="$2" served="$work/manifest" ours theirs
  if fetch "$ota_url/$path" "$served" && ! cmp -s "$served" "$file"; then
    ours="$(commit_time "$file")" || exit 1
    theirs="$(commit_time "$served")" || exit 1
    ((ours > theirs)) || return 1
  fi
  log "Publishing $path"
  rclone copyto --ignore-times --header-upload "Cache-Control: no-cache" \
    --header-upload "Content-Type: $manifest_type" "$file" "$ota_feed/$path" ||
    die "$path can't be uploaded"
  check_served "$ota_url/$path" "$file" "$manifest_type"
}

put_latest() {
  rclone copyto --ignore-times --header-upload "Cache-Control: no-cache" "$1" "$feed/$2"
  check_served "$site_url/$2" "$1" application/json
}

# Offers an APK to a track that isn't offered it, or a newer one, yet.
offer() {
  local file="$1" track="$2" offered="$work/offered.json" path="android/$2/latest.json"
  if fetch_latest "$path" "$offered"; then
    ! cmp -s "$file" "$offered" || return 0
    newer_than "$(jq -r .version "$file")" "$(jq -r .version "$offered")" || return 0
  fi
  log "Offering the APK of $(jq -r .version "$file") to $track"
  put_latest "$file" "$path"
}

manifest_assets() { manifest_body "$1" | jq -er '[.launchAsset, .assets[]?][].url'; }

check_assets_served() {
  # No body: the phone checks each asset against the signed manifest.
  manifest_assets "$1" | sort -u | xargs -P 8 -I{} curl -fsSI --retry 3 -o /dev/null {} ||
    die "not every asset of the update is reachable"
}

# The query keeps this download out of the cache of the address phones use: a failed run may replace
# the file as long as nothing names it.
check_apk_served() {
  local latest="$1" apk="$work/apk"
  fetch "$(jq -r .url "$latest")?check=$(jq -r .sha256 "$latest")" "$apk" || die "$(jq -r .url "$latest") is not there"
  [[ "$(sha256 "$apk")" == "$(jq -r .sha256 "$latest")" ]] || die "$(jq -r .url "$latest") serves other bytes"
  rm "$apk"
}

cmd_plan() {
  local version="$1" runtime="$2" latest="$work/newest.json" built
  check_version "$version"
  check_runtime "$runtime"
  if ! fetch_latest "$newest_apk" "$latest"; then
    log "No APK yet"
    echo apk=true
    return
  fi
  built="$(jq -r .version "$latest")"
  if [[ "$(jq -r .runtimeVersion "$latest")" == "$runtime" ]]; then
    ! newer_than "$built" "$version" || die "the newest APK, $built, is newer than $version"
    log "The APK of $built has this runtime version"
    echo apk=false
  else
    newer_than "$version" "$built" || die "$version is not newer than the newest APK, $built, and needs another"
    log "The APK of $built has another runtime version"
    echo apk=true
  fi
}

check_update() {
  local build="$1" runtime="$2" body="$3" file hash url now
  jq -e --arg runtime "$runtime" '.runtimeVersion == $runtime and (.launchAsset.url | strings)
    and (.id | strings | test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"))' "$body" >/dev/null ||
    die "$body is not an update for $runtime"
  # One from the future would keep phones from taking any update until then.
  now="$(date +%s)"
  (($(date -d "$(jq -er .createdAt "$body")" +%s) <= now + 3600)) || die "the update is from the future"
  for file in "$build"/assets/*; do
    [[ "$(basename "$file")" == "$(sha256 "$file")" ]] || die "$file is not named after its content"
  done
  while IFS=$'\t' read -r url hash; do
    file="$build/assets/${url##*/}"
    [[ "$url" == "$ota_url/assets/${url##*/}" && -f "$file" ]] || die "the update names $url, which is not in the build"
    [[ "$hash" == "$(openssl dgst -sha256 -binary "$file" | base64 -w0 | tr '+/' '-_' | tr -d =)" ]] ||
      die "the update has a wrong hash for $url"
  done < <(jq -r '[.launchAsset, .assets[]?][] | [.url, .hash] | @tsv' "$body")
}

app_runtime() {
  local aapt2="$1" apk="$2" id value
  id="$("$aapt2" dump xmltree --file AndroidManifest.xml "$apk" |
    sed -n '/EXPO_RUNTIME_VERSION"/{n;s/.*=@\([^ ]*\).*/\1/p;}')"
  [[ -n "$id" ]] || die "$apk has no runtime version"
  # An APK's manifest names the resource by number, a bundle's by name.
  value="$("$aapt2" dump resources "$apk" | sed -nE "\\#resource ($id .*|0x[0-9a-f]+ $id)\$#{n;s/.*\"(.*)\".*/\1/p;}")"
  # The fingerprint policy keeps it in a file, which the build writes.
  if [[ "$value" == file:fingerprint ]]; then unzip -p "$apk" assets/fingerprint; else printf '%s' "$value"; fi
}

# What is signed can be installed over the app, so only a release build of this version is. Prints the
# version code.
check_app() {
  local aapt2="$1" unsigned="$2" version="$3" runtime="$4" badging
  badging="$("$aapt2" dump badging "$unsigned")" || die "$unsigned is not an app"
  grep -qF "package: name='$package' " <<<"$badging" || die "$unsigned is not $package"
  grep -qF " versionName='$version' " <<<"$badging" || die "$unsigned is not $version"
  ! grep -q '^application-debuggable' <<<"$badging" || die "$unsigned is a debug build"
  grep -qx "native-code: 'arm64-v8a'" <<<"$badging" || die "$unsigned is not for arm64-v8a alone"
  [[ "$(app_runtime "$aapt2" "$unsigned")" == "$runtime" ]] ||
    die "$unsigned was built for another runtime version, so it would never see an update for $runtime"
  sed -nE "s/^package:.* versionCode='([0-9]+)'.*/\1/p" <<<"$badging"
}

sign_apk() {
  local tools="$1" unsigned="$2" version="$3" runtime="$4" out="$5" code apk="$5/F10-Code-$3-arm64.apk"
  code="$(check_app "$tools/aapt2" "$unsigned" "$version" "$runtime")"
  # It replaces the debug signature a build without a key has.
  "$tools/apksigner" sign --ks "$F10_MOBILE_KEYSTORE_FILE" --ks-key-alias f10code \
    --ks-pass env:F10_MOBILE_KEYSTORE_PASSWORD --v4-signing-enabled false --out "$apk" "$unsigned"
  [[ "$("$tools/apksigner" verify --print-certs "$apk" | grep -oE 'certificate SHA-256 digest: [0-9a-f]+' | sort -u)" == \
    "certificate SHA-256 digest: $(openssl x509 -in "$certs/f10-apk.pem" -outform DER | sha256sum | cut -d' ' -f1)" ]] ||
    die "the APK key is not the one of apps/mobile/certs/f10-apk.pem"
  "$tools/zipalign" -c -P 16 4 "$apk" >/dev/null || die "$apk is not aligned to 16 KiB pages"
  jq -n --arg version "$version" --argjson code "$code" --arg runtime "$runtime" \
    --arg url "$site_url/android/apk/v$version/F10-Code-$version-arm64.apk" \
    --arg sha256 "$(sha256 "$apk")" --argjson size "$(stat -c %s "$apk")" \
    '{version: $version, versionCode: $code, runtimeVersion: $runtime, url: $url, sha256: $sha256, size: $size}' \
    >"$out/latest.json"
}

sign_bundle() {
  local tools="$1" unsigned="$2" version="$3" runtime="$4" out="$5" other code
  local base="$work/base" app="$work/${2##*/}" aab="$5/play/${2##*/}" jdk="${JAVA_HOME:+$JAVA_HOME/bin/}"
  [[ -f "$unsigned" ]] || die "$unsigned is missing"
  # Another module would escape the checks below, and jarsigner keeps signatures that are there.
  other="$(unzip -Z1 "$unsigned" | grep -vE '^(base/|BUNDLE-METADATA/|BundleConfig\.pb$)' | head -1)" || true
  [[ -z "$other" ]] || die "$unsigned contains $other, which our bundles don't have"
  # aapt2 doesn't read bundles, but it does read APKs whose manifest and resources are protobufs, and
  # the base module is one with the manifest elsewhere.
  unzip -q "$unsigned" 'base/*' -d "$work"
  mv "$base/manifest/AndroidManifest.xml" "$base/"
  (cd "$base" && zip -q -0 -r "$app" AndroidManifest.xml resources.pb lib assets)
  code="$(check_app "$tools/aapt2" "$app" "$version" "$runtime")"
  [[ "$code" == "$(jq .versionCode "$out/latest.json")" ]] || die "$unsigned has another version code than the APK"
  rm -r "$base" "$app"
  mkdir -p "$out/play"
  # apksigner doesn't sign bundles.
  "${jdk}jarsigner" -keystore "$F10_MOBILE_KEYSTORE_FILE" -storetype PKCS12 \
    -storepass:env F10_MOBILE_KEYSTORE_PASSWORD -digestalg SHA-256 -sigalg SHA256withRSA \
    -signedjar "$aab" "$unsigned" f10code >"$work/jarsigner" || die "jarsigner: $(cat "$work/jarsigner")"
  # Without -strict, unsigned files and other signers are only warnings. With it, a self-signed
  # certificate fails unless a keystore names it, so this one holds ours and nothing else.
  "${jdk}keytool" -importcert -noprompt -alias f10code -file "$certs/f10-apk.pem" \
    -keystore "$work/trusted" -storetype PKCS12 -storepass public 2>/dev/null
  "${jdk}jarsigner" -J-Duser.language=en -verify -strict -keystore "$work/trusted" -storetype PKCS12 \
    -storepass public "$aab" f10code >"$work/jarsigner" && grep -qx 'jar verified\.' "$work/jarsigner" ||
    die "the bundle is not signed with the key of apps/mobile/certs/f10-apk.pem: $(cat "$work/jarsigner")"
}

# Stable's manifest is Nightly's under another ID. A phone keeps the headers it first got an update
# with, and doesn't change them when it meets the same ID on the other track: it would then never
# start that update there. Derived, so that signing the same build again gives the same ID.
stable_id() {
  local hash
  hash="$(printf 'f10code stable %s' "$1" | sha256sum)"
  # Version 8, a UUID of our own making.
  printf '%s-%s-8%s-a%s-%s' "${hash:0:8}" "${hash:8:4}" "${hash:12:3}" "${hash:15:3}" "${hash:18:12}"
}

cmd_sign() {
  local build="$1" version="$2" runtime="$3" out="$4" body apk at tools
  check_version "$version"
  check_runtime "$runtime"
  body="$build/android/updates/$runtime/manifest.json"
  apk="$build/android/apk/v$version/F10-Code-$version-arm64.apk"
  [[ -f "$body" ]] || die "$body is missing"
  check_update "$build" "$runtime" "$body"
  mkdir -p "$out/assets"
  cp "$build"/assets/* "$out/assets/"
  write_manifest manifest "$body" "$out/nightly-manifest"
  # A phone's database holds one update per creation time, so Stable's is a millisecond later.
  at="$(($(date -d "$(jq -er .createdAt "$body")" +%s%3N) + 1))"
  jq -cj --arg id "$(stable_id "$(jq -r .id "$body")")" \
    --arg at "$(date -u -d "@${at%???}.${at: -3}" +%FT%T.%3NZ)" '.id = $id | .createdAt = $at' "$body" >"$work/stable.json"
  write_manifest manifest "$work/stable.json" "$out/stable-manifest"
  jq -n --arg version "$version" --arg runtime "$runtime" '{version: $version, runtimeVersion: $runtime}' >"$out/release.json"
  [[ -f "$apk" ]] || return 0
  : "${F10_MOBILE_KEYSTORE_FILE:?}" "${F10_MOBILE_KEYSTORE_PASSWORD:?}" "${ANDROID_HOME:?}"
  tools="$(printf '%s\n' "$ANDROID_HOME"/build-tools/*.*.* | grep -E '/[0-9.]+$' | sort -V | tail -1)"
  sign_apk "$tools" "$apk" "$version" "$runtime" "$out"
  sign_bundle "$tools" "$build/play/F10-Code-$version-arm64.aab" "$version" "$runtime" "$out"
}

cmd_publish() {
  local signed="$1" version="$2" runtime apk newest="$work/newest.json"
  check_version "$version"
  runtime="$(jq -er .runtimeVersion "$signed/release.json")"
  check_runtime "$runtime"
  [[ "$(jq -r .version "$signed/release.json")" == "$version" ]] || die "$signed is not $version"
  # A job of an old run started again must not take phones back. This is also why the app is never
  # newer than what computers can update to.
  fetch "$site_url/releases/nightly-linux.yml" "$work/nightly.yml" || die "there is no nightly"
  grep -qx "version: $version" "$work/nightly.yml" ||
    die "Nightly is $(sed -n 's/^version: //p' "$work/nightly.yml"), not $version"

  # Before anything is uploaded.
  apk="$signed/F10-Code-$version-arm64.apk"
  if fetch_latest "$newest_apk" "$newest"; then
    if [[ -f "$apk" ]] && ! cmp -s "$newest" "$signed/latest.json"; then
      newer_than "$version" "$(jq -r .version "$newest")" ||
        die "the newest APK is $(jq -r .version "$newest") already, with other bytes"
      # Android refuses to install a lower one over the app.
      (($(jq .versionCode "$signed/latest.json") > $(jq .versionCode "$newest"))) ||
        die "the version code is not higher than the one of $(jq -r .version "$newest")"
    fi
  else
    [[ -f "$apk" ]] || die "there is no APK yet, and this build has none"
  fi
  [[ -f "$apk" ]] || cp "$newest" "$signed/latest.json"
  [[ "$(jq -r .runtimeVersion "$signed/latest.json")" == "$runtime" ]] ||
    die "the newest APK has another runtime version, and this build has none"
  use_feed
  use_ota_feed

  # Each file before the one that names it, so a run that stops anywhere can start again.
  rclone copy --ignore-existing --transfers 32 --checkers 32 --header-upload "$immutable" "$signed/assets" "$ota_feed/assets"
  check_assets_served "$signed/nightly-manifest"
  if [[ -f "$apk" ]]; then
    rclone copyto --s3-upload-concurrency 8 --s3-chunk-size 16M --header-upload "$immutable" \
      --header-upload "Content-Type: application/vnd.android.package-archive" \
      "$apk" "$feed/android/apk/v$version/$(basename "$apk")"
  fi
  check_apk_served "$signed/latest.json"
  put_manifest "$signed/nightly-manifest" "android/updates/$runtime/nightly/manifest" ||
    die "Nightly has a newer update for $runtime"
  # Phones are offered an APK only once it can get updates.
  [[ ! -f "$apk" ]] || put_latest "$signed/latest.json" "$newest_apk"
  if [[ "$offer_new_apk_to_nightly" == true ]]; then offer "$signed/latest.json" nightly; fi

  # Assets and APKs never change once published, so only what names them waits for promotion.
  rm -rf "$signed/staged"
  mkdir "$signed/staged"
  cp "$signed/stable-manifest" "$signed/staged/manifest"
  cp "$signed"/{release.json,latest.json} "$signed/staged/"
}

cmd_stage() {
  local dir="$1" version="$2"
  [[ "$(jq -r .version "$dir/release.json")" == "$version" ]] || die "$dir is not $version"
  use_feed
  # All of dir, as f10-staged.sh listed it.
  rclone sync "$dir" "$feed/staging/v$version/mobile"
  log "Staged the Android app of $version"
}

cmd_publish_pending() {
  local listing version runtime v dir="$work/pending"
  local -a versions
  use_feed
  # The feed answers, so an error here is a pending/ that was never made.
  listing="$(rclone lsf --dirs-only "$feed/mobile/pending/" 2>/dev/null)" || listing=""
  mapfile -t versions < <(sed -n 's#^v\(.*\)/$#\1#p' <<<"$listing" | sort -V)
  if ((${#versions[@]} == 0)); then
    log "No Android app is waiting to be published"
    return
  fi
  version="${versions[-1]}"
  rclone copy "$feed/mobile/pending/v$version/" "$dir"
  if [[ "$feed" == r2:* ]]; then
    "$(dirname "$0")/f10-staged.sh" check "$dir" "$version" mobile
  fi
  runtime="$(jq -er .runtimeVersion "$dir/release.json")"
  check_runtime "$runtime"
  [[ "$(jq -r .version "$dir/release.json") $(jq -r .runtimeVersion "$dir/latest.json")" == "$version $runtime" ]] ||
    die "mobile/pending/v$version is not a build of $version"
  use_ota_feed
  check_assets_served "$dir/manifest"
  check_apk_served "$dir/latest.json"
  put_manifest "$dir/manifest" "android/updates/$runtime/manifest" ||
    echo "::warning::Stable has a newer update or rollback for $runtime than $version, so it stays."
  offer "$dir/latest.json" stable
  # Only does something while new APKs wait for promotion (offer_new_apk_to_nightly).
  offer "$dir/latest.json" nightly
  for v in "${versions[@]}"; do
    rclone purge "$feed/mobile/pending/v$v"
  done
  cmd_check_tracks "$runtime"
}

serves_track() { fetch "$ota_url/$2/manifest" "$work/track" -H "expo-channel-name: $1" && cmp -s "$work/track" "$3"; }

# The rule that sends a phone on Nightly to its manifest lives in the Cloudflare dashboard, where a
# mistake shows only here.
cmd_check_tracks() {
  local runtime="$1" path stable="$work/stable"
  local rule="check the URL rewrite rule (docs/operations/06_f10-release.md#android-app)"
  check_runtime "$runtime"
  use_ota_feed
  path="android/updates/$runtime"
  rclone copyto "$ota_feed/$path/nightly/manifest" "$work/nightly"
  serves_track nightly "$path" "$work/nightly" ||
    die "$ota_url does not serve phones on Nightly their update; $rule"
  if [[ -n "$(rclone lsf "$ota_feed/$path/" --include /manifest)" ]]; then
    rclone copyto "$ota_feed/$path/manifest" "$stable"
    serves_track stable "$path" "$stable" ||
      die "$ota_url does not serve phones on Stable their update; $rule"
  elif fetch "$ota_url/$path/manifest" "$work/track" -H 'expo-channel-name: stable'; then
    die "$ota_url serves phones on Stable an update, but none is published; $rule"
  fi
  fetch "$ota_url/$path/nightly/manifest" "$work/track" -D "$work/headers" || die "$ota_url/$path/nightly/manifest is not there"
  grep -qiE $'^expo-protocol-version: *1[ \r]*$' "$work/headers" ||
    die "$ota_url sends no expo-protocol-version, so phones refuse every update; check the response header rule (docs/operations/06_f10-release.md#android-app)"
  log "Each track gets its own update"
}

cmd_sign_rollback() {
  local runtime="$1" out="$2"
  check_runtime "$runtime"
  mkdir -p "$out"
  jq -cnj --arg at "$(date -u +%FT%T.%3NZ)" '{type: "rollBackToEmbedded", parameters: {commitTime: $at}}' >"$work/directive"
  write_manifest directive "$work/directive" "$out/manifest"
}

cmd_publish_rollback() {
  local dir="$1" runtime="$2" track="$3" path
  check_runtime "$runtime"
  case "$track" in
    nightly) path="android/updates/$runtime/nightly/manifest" ;;
    stable) path="android/updates/$runtime/manifest" ;;
    *) die "$track is not a track" ;;
  esac
  use_ota_feed
  fetch "$ota_url/$path" "$work/current" || die "$track has no update for $runtime"
  put_manifest "$dir/manifest" "$path" || die "$track has a newer update for $runtime"
}

command="${1:-}"
case "$command" in
  publish-pending) args=1 ;;
  check-tracks) args=2 ;;
  plan | publish | stage | sign-rollback) args=3 ;;
  publish-rollback) args=4 ;;
  sign) args=5 ;;
  -h | --help) usage; exit ;;
  *) usage >&2; exit 2 ;;
esac
(($# == args)) || { usage >&2; exit 2; }
"cmd_${command//-/_}" "${@:2}"
