#!/usr/bin/env bash
# Puts the Android app on Google Play through its Developer API: every new bundle on internal
# testing, and the one Stable offers on closed testing. CI runs this from f10-release.yml and f10-promote.yml.
# Runbook: docs/operations/06_f10-release.md#google-play.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/f10-play.sh <command>

  internal <bundle> <version-code>  Release the bundle to internal testing
  closed                            Release the build Stable offers to closed testing
  draft                             Make the build Stable offers a draft release on production,
                                    once Google lets the app go there. CI doesn't run it yet

All read what is on Play first and do nothing if it is there, or something newer. They stop when
they would change what someone made or saved in Play Console. They need
F10_PLAY_IDENTITY_PROVIDER, F10_PLAY_SERVICE_ACCOUNT and a GitHub job with id-token: write.

A rehearsal can replace F10_PLAY_URL, F10_PLAY_STS_URL, F10_PLAY_CREDENTIALS_URL and F10_SITE_URL.
USAGE
}

play_url="${F10_PLAY_URL:-https://androidpublisher.googleapis.com}"
sts_url="${F10_PLAY_STS_URL:-https://sts.googleapis.com}"
credentials_url="${F10_PLAY_CREDENTIALS_URL:-https://iamcredentials.googleapis.com}"
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
app=androidpublisher/v3/applications/app.f10code.mobile
runbook=docs/operations/06_f10-release.md#google-play

work="$(mktemp -d)"
body="$work/body"
status=""
edit=""
again=false

log() { printf '==> %s\n' "$*" >&2; }
die() { printf '::error::%s\n' "$*" >&2; exit 1; }
finish() {
  printf '::%s::%s\n' "$1" "$2"
  [[ -z "${GITHUB_STEP_SUMMARY:-}" ]] || printf '%s\n' "$2" >>"$GITHUB_STEP_SUMMARY"
  exit 0
}
cleanup() {
  # Left alone, an edit expires by itself.
  [[ -z "$edit" ]] || curl -sS --max-time 30 -o /dev/null -X DELETE -H "@$work/auth" "$play_url/$app/edits/$edit" || true
  rm -rf "$work"
}
trap cleanup EXIT

retries=(--retry 4 --retry-all-errors)

# Puts the answer in $body and its HTTP status in $status, 000 when there was none.
send() {
  status="$(curl -sS --max-time 120 -o "$body" -w '%{http_code}' "$@")" || status=000
  [[ "$status" != 000 ]] || : >"$body"
}
ok() { [[ "$status" == 2?? ]]; }
call() {
  local method="$1" path="$2"
  shift 2
  send "${retries[@]}" -X "$method" -H "@$work/auth" -H 'Content-Type: application/json' "$@" "$play_url/$app/$path"
}
# Google's STS answers with a string in .error, the other APIs with an object.
message() { jq -r '.error_description? // .error.message? // .error? // empty' "$body" 2>/dev/null || true; }
said() { grep -qiE -- "$1" "$body"; }

# Ends the run, unless another edit got in the way: then $again is true, and the run starts over.
refused() {
  local text
  text="$(message)"
  if said 'only releases with status draft may be created on draft app'; then
    finish notice "Google Play has published no release of the app yet, so it takes none from CI. Finish the app's setup and its first release in Play Console: $runbook"
  elif said '"CHANGES_ALREADY_IN_REVIEW"'; then
    wait_for_someone "Google is reviewing changes to the app, and a commit would cancel that review."
  elif [[ "$status" == 409 ]] || grep -qiE '\bedit\b.*(deleted|expired|committed|invalid|not found)' <<<"$text"; then
    log "$1: ${text:-HTTP $status}"
    again=true
  else
    die "$1: HTTP $status${text:+, $text}"
  fi
}

# For what someone has to finish first. The next promotion run looks again by itself, but nothing does
# for internal testing, so there it is an error.
wait_for_someone() {
  [[ "$command" != internal ]] || die "$1 Run this job again after that: $runbook"
  finish notice "$1 So Stable's build isn't on Google Play's $command track yet, and the next promotion run looks again: $runbook"
}

mask() { [[ "${GITHUB_ACTIONS:-}" != true ]] || printf '::add-mask::%s\n' "$(<"$1")"; }

# GitHub's token for this job, for a federated one of Google's, for one of the service account. They
# are only ever in files here, never in an argument.
sign_in() {
  local audience="iam.googleapis.com/${F10_PLAY_IDENTITY_PROVIDER:?}"
  : "${F10_PLAY_SERVICE_ACCOUNT:?}" "${ACTIONS_ID_TOKEN_REQUEST_URL:?}" "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:?}"
  printf 'Authorization: Bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" >"$work/auth"
  send "${retries[@]}" -H "@$work/auth" --url-query "audience=https://$audience" "$ACTIONS_ID_TOKEN_REQUEST_URL"
  ok && jq -erj '.value | strings' "$body" >"$work/token" || die "GitHub gave no identity token: HTTP $status"
  mask "$work/token"

  jq -n --arg audience "//$audience" --rawfile token "$work/token" '{
    audience: $audience, subjectToken: $token,
    grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
    requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
    subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    scope: "https://www.googleapis.com/auth/cloud-platform"}' >"$work/request"
  send "${retries[@]}" -H 'Content-Type: application/json' --data "@$work/request" "$sts_url/v1/token"
  ok && jq -erj '.access_token | strings' "$body" >"$work/token" ||
    die "Google did not accept this job's identity: HTTP $status, $(message)"
  mask "$work/token"

  printf 'Authorization: Bearer %s\n' "$(<"$work/token")" >"$work/auth"
  send "${retries[@]}" -H "@$work/auth" -H 'Content-Type: application/json' \
    --data '{"scope": ["https://www.googleapis.com/auth/androidpublisher"], "lifetime": "900s"}' \
    "$credentials_url/v1/projects/-/serviceAccounts/$F10_PLAY_SERVICE_ACCOUNT:generateAccessToken"
  ok && jq -erj '.accessToken | strings' "$body" >"$work/token" ||
    die "Google gave no token for the service account: HTTP $status, $(message)"
  mask "$work/token"
  printf 'Authorization: Bearer %s\n' "$(<"$work/token")" >"$work/auth"
  rm "$work/token" "$work/request" "$body"
}

# Opens an edit and reads the app's tracks and bundles into $work.
open_edit() {
  call POST edits --data '{}'
  if [[ "$status" == 404 ]] && said 'package not found'; then
    finish notice "Google Play doesn't know the app until its first bundle is uploaded by hand: $runbook"
  fi
  ok || { refused "Can't open an edit"; return; }
  edit="$(jq -er '.id | strings' "$body")" || die "Google Play returned an edit without an ID"
  call GET "edits/$edit/tracks"
  ok || { refused "Can't read the tracks"; return; }
  cp "$body" "$work/tracks.json"
  call GET "edits/$edit/bundles"
  ok || { refused "Can't read the bundles"; return; }
  cp "$body" "$work/bundles.json"
}

# Google documents that the list has the tracks without releases too.
releases() {
  jq -ce --arg track "$1" '.tracks[]? | select(.track == $track) | .releases // []' "$work/tracks.json"
}
newest_code() { jq '[.[].versionCodes[]? | tonumber] | max // 0' <<<"$1"; }
bundle_sha256() { jq -r --argjson code "$1" '[.bundles[]? | select(.versionCode == $code)][0].sha256 // empty' "$work/bundles.json"; }

put_track() {
  jq -n --arg track "$1" --argjson releases "$2" '{track: $track, releases: $releases}' >"$work/track.json"
  call PUT "edits/$edit/tracks/$1" --data "@$work/track.json"
}

# A commit also sends for review what someone saved in Play Console and didn't send yet, and Play
# tells only about releases. What is saved after this check ends the edit.
check_unsent() {
  local states
  call GET tracks/production/releases
  ok || { refused "Can't read the state of production's releases"; return; }
  states="$(jq -r '.releases[]? | .releaseLifecycleState // "none" | ltrimstr("RELEASE_LIFECYCLE_STATE_")' "$body")" ||
    die "Google Play returned no list of production's releases"
  ! grep -qx NOT_SENT_FOR_REVIEW <<<"$states" ||
    wait_for_someone "Production has a release in Play Console that is not sent for review yet, and a commit would send it."
  states="$(grep -vxE 'DRAFT|IN_REVIEW|QUEUED|APPROVED_NOT_PUBLISHED|NOT_APPROVED|PUBLISHED|' <<<"$states")" || return 0
  die "Production has a release in an unknown state: $states"
}

commit() {
  local retries=()
  call POST "edits/$edit:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW" --data ''
  if ok; then
    edit=""
  elif [[ "$status" == 000 || "$status" == 5?? ]]; then
    # It may have been committed all the same, which the next look at the tracks shows.
    log "Google Play did not confirm the edit (HTTP $status)"
    again=true
  else
    refused "Google Play refused the edit"
  fi
}

# Google's resumable upload: https://developers.google.com/android-publisher/upload
upload() {
  local file="$1" code="$2" size session part="$1" offset=0 try
  local -a auth=(-H "@$work/auth") range=()
  size="$(stat -c %s "$file")"
  send "${retries[@]}" -X POST "${auth[@]}" -D "$work/headers" --data '' \
    -H 'X-Upload-Content-Type: application/octet-stream' -H "X-Upload-Content-Length: $size" \
    "$play_url/upload/$app/edits/$edit/bundles?uploadType=resumable"
  ok || { refused "Can't start the upload"; return; }
  session="$(sed -nE 's/^location: *([^[:space:]]+)[[:space:]]*$/\1/Ip' "$work/headers" | tail -1)"
  [[ "$session" == "$play_url"/* || "$session" =~ ^https://[a-z0-9.-]+\.googleapis\.com/ ]] ||
    die "Google Play gave no address to upload to"

  for try in 1 2 3 4 5 6; do
    log "Uploading the bundle from byte $offset of $size"
    send --max-time 600 "${auth[@]}" -H 'Content-Type: application/octet-stream' -H 'Expect:' "${range[@]}" \
      -T "$part" "$session"
    # An interrupted upload goes on after what Google has of it.
    while [[ "$status" == 000 || "$status" == 408 || "$status" == 429 || "$status" == 5?? ]]; do
      ((try < 6)) || die "The upload failed too often: HTTP $status"
      sleep "$((2 ** try))"
      send "${auth[@]}" -D "$work/headers" -X PUT --data '' -H "Content-Range: bytes */$size" "$session"
      ((++try))
    done
    [[ "$status" == 308 ]] || break
    offset="$(sed -nE 's/^range: *(bytes=)?0-([0-9]+)[[:space:]]*$/\2/Ip' "$work/headers" | tail -1)"
    offset="$((${offset:--1} + 1))"
    part="$work/rest"
    tail -c "+$((offset + 1))" "$file" >"$part"
    range=(-H "Content-Range: bytes $offset-$((size - 1))/$size")
  done
  if [[ "$status" == 404 || "$status" == 410 ]]; then
    log "The upload expired"
    again=true
  elif ! ok; then
    # Play lists only bundles in use, so it can know this one all the same.
    said 'apkUpgradeVersionConflict|version code.* already been used' || { refused "Google Play refused the bundle"; return; }
    printf '::warning::%s\n' "Google Play has version code $code already but doesn't list its bundle, so this can't check that it is the same one."
  else
    jq -e --argjson code "$code" --arg sha256 "$(sha256sum "$file" | cut -d' ' -f1)" \
      '.versionCode == $code and .sha256 == $sha256' "$body" >/dev/null || die "Google Play received another bundle than $file"
  fi
}

internal() {
  local file="$1" code="$2" current track known newest
  open_edit
  [[ "$again" == false ]] || return 0
  # Google's documentation calls the track qa, and other tools call it internal.
  track="$(jq -er '[.tracks[]?.track | select(IN("internal", "qa"))] | if length == 1 then .[0] else empty end' "$work/tracks.json")" ||
    die "Google Play lists no internal testing track: $(jq -c '[.tracks[]?.track]' "$work/tracks.json")"
  current="$(releases "$track")"
  if jq -e --arg code "$code" 'any(.status == "completed" and (.versionCodes // [] | index($code)))' <<<"$current" >/dev/null; then
    finish notice "Internal testing on Google Play has version code $code already."
  fi
  # This job only ever leaves completed ones.
  jq -e 'all(.status == "completed")' <<<"$current" >/dev/null ||
    wait_for_someone "Internal testing has a release that someone made in Play Console and didn't finish. Release or discard it."
  newest="$(newest_code "$current")"
  ((newest < code)) || finish notice "Internal testing on Google Play has version code $newest, newer than $code."

  known="$(bundle_sha256 "$code")"
  if [[ -z "$known" ]]; then
    upload "$file" "$code"
    [[ "$again" == false ]] || return 0
  elif [[ "$known" != "$(sha256sum "$file" | cut -d' ' -f1)" ]]; then
    die "Google Play has another bundle with version code $code"
  fi
  put_track "$track" "$(jq -nc --arg code "$code" '[{versionCodes: [$code], status: "completed"}]')"
  ok || { refused "Can't release to internal testing"; return; }
  check_unsent
  [[ "$again" == true ]] || commit
  [[ "$again" == false ]] || return 0
  finish notice "Version code $code is out on Google Play's internal testing."
}

# Sets the caller's $code and $version to what Stable offers.
stable_build() {
  send "${retries[@]}" -H 'Cache-Control: no-cache' "$site_url/android/stable/latest.json"
  [[ "$status" != 404 ]] || finish notice "Stable has no Android app yet."
  ok && jq -e '(.versionCode | numbers | . > 0 and . == floor)
    and (.version | strings | test("^[0-9]+\\.[0-9]+\\.[0-9]+-f10\\.[0-9]+\\z"))' "$body" >/dev/null ||
    die "$site_url/android/stable/latest.json does not describe an APK: HTTP $status"
  code="$(jq .versionCode "$body")"
  version="$(jq -r .version "$body")"
}

# Ends the run if Play refused the track because it doesn't have Stable's bundle.
check_bundle() {
  if [[ "$status" == 400 || "$status" == 404 ]] && [[ -z "$(bundle_sha256 "$code")" ]] && message | grep -qi 'version code'; then
    finish warning "Google Play doesn't have the bundle of $version ($code), which Stable offers, so $1 doesn't get it ($(message)). Upload it by hand if it exists, or wait until Stable has a build with one: $runbook"
  fi
}

closed() {
  local code version current newest
  stable_build
  open_edit
  [[ "$again" == false ]] || return 0
  # The API's name for the closed testing track that every app has.
  current="$(releases alpha)" || die "Google Play lists no closed testing track: $(jq -c '[.tracks[]?.track]' "$work/tracks.json")"
  if jq -e --arg code "$code" 'any(.status == "completed" and (.versionCodes // [] | index($code)))' <<<"$current" >/dev/null; then
    finish notice "Closed testing on Google Play has $version ($code) already."
  fi
  jq -e 'all(.status == "completed")' <<<"$current" >/dev/null ||
    wait_for_someone "Closed testing has a release that someone made in Play Console and didn't finish. Release or discard it."
  newest="$(newest_code "$current")"
  ((newest < code)) || finish notice "Closed testing on Google Play has version code $newest, newer than Stable's $code."

  put_track alpha "$(jq -nc --arg code "$code" '[{versionCodes: [$code], status: "completed"}]')"
  check_bundle "closed testing"
  ok || { refused "Can't release to closed testing"; return; }
  check_unsent
  [[ "$again" == true ]] || commit
  [[ "$again" == false ]] || return 0
  finish notice "$version ($code) is released to Google Play's closed testing. Testers get it once Google has reviewed it."
}

draft() {
  local code version current newest next
  stable_build
  open_edit
  [[ "$again" == false ]] || return 0
  current="$(releases production)" || die "Google Play lists no production track"
  newest="$(newest_code "$current")"
  if ((newest >= code)); then
    log "Production on Google Play has version code $newest, and Stable $code"
    exit 0
  fi
  # Play Console names a release after its version code, so only this script's drafts look like this.
  # With release notes or anything else added, one is no longer just this script's.
  jq -e 'map(select(.status == "draft")) | all((.name // "" | test("^[0-9.]+-f10\\.[0-9]+ from CI\\z"))
    and (.versionCodes // [] | length == 1) and ((.releaseNotes // []) == []) and ((.inAppUpdatePriority // 0) == 0)
    and (keys - ["name", "status", "versionCodes", "releaseNotes", "inAppUpdatePriority"] == []))' <<<"$current" >/dev/null ||
    wait_for_someone "Production has a draft that someone made or changed in Play Console. Release or discard it."

  # What is sent replaces the track's releases, so the live ones go along unchanged. A track has at
  # most one draft, and one that is here is older.
  next="$(jq -c --arg code "$code" --arg name "$version from CI" \
    'map(select(.status != "draft")) + [{name: $name, versionCodes: [$code], status: "draft"}]' <<<"$current")"
  put_track production "$next"
  check_bundle production
  ok || { refused "Can't make a draft on production"; return; }
  jq -e --argjson sent "$next" 'def key: map({status, userFraction, codes: (.versionCodes // [] | sort)});
    ($sent | key) - (.releases // [] | key) == []' "$body" >/dev/null || die "Google Play would change production's other releases: $(jq -c .releases "$body")"
  check_unsent
  [[ "$again" == true ]] || commit
  [[ "$again" == false ]] || return 0
  finish notice "$version ($code) is a draft on Google Play's production track. Review it and start its rollout in Play Console: $runbook"
}

command="${1:-}"
case "$command" in
  internal) args=3 ;;
  closed | draft) args=1 ;;
  -h | --help) usage; exit ;;
  *) usage >&2; exit 2 ;;
esac
(($# == args)) || { usage >&2; exit 2; }
if [[ "$command" == internal ]]; then
  [[ -f "$2" ]] || die "$2 is missing"
  [[ "$3" =~ ^[1-9][0-9]*$ ]] || die "'$3' is not a version code"
fi
sign_in
# Every change starts from what is on Play now, so it can start over when its edit is lost: a change
# in Play Console ends it.
for _ in 1 2 3; do
  again=false
  "$command" "${@:2}"
  sleep 5
done
die "Google Play kept dropping the edit"
