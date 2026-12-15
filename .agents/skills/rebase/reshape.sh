#!/usr/bin/env bash
# Rebuilds the commits in BASE..HEAD as one commit per area below, in that order, with HEAD's
# tree, then moves the current branch there. A rebase then stops at most once per area for an
# upstream hunk, however many commits touched it. Each area commit lists the subjects it folds.
# Usage: reshape.sh <base>
set -euo pipefail -f # -f: the area globs below match paths, not files here

base=$(git rev-parse --verify "$1^{commit}")
tip=$(git rev-parse --verify HEAD)

# subject|glob ...  A changed path goes to the first area with a matching glob (`*` crosses `/`).
areas=(
  "feat(contracts): VM thread fields, settings and helpers|packages/contracts/* packages/provider-core/* packages/shared/* packages/client-runtime/*"
  "feat(vm): a Firecracker runtime, guest image and vm:prove for VM threads|packages/vm-firecracker/* packages/host-files/* native/vm-agent/* .github/* scripts/* package.json pnpm-lock.yaml"
  "feat(server): VM-isolated threads|apps/server/* evals/*"
  "chore(i18n): translate the VM thread copy|apps/*/src/i18n/translations/*"
  "feat(web): VM threads in the web app|apps/web/* apps/mobile/*"
  "feat(f10): ship the desktop app and its packages as F10 Code|apps/desktop/* assets/* packaging/* packages/audio-cpp/* packages/ssh/* README.md vite.config.ts"
  "docs: VM threads for users and maintainers|docs/* vm-fork/* AGENTS.md SECURITY.md"
  "feat(skills): the rebase skill rebases the fork and re-proves VM isolation|.agents/* .claude/*"
  "build(nix): a flake builds the VM's third-party binaries reproducibly|nix/*"
)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

declare -A areaOf=()
unassigned=()
while IFS= read -r path; do
  for i in "${!areas[@]}"; do
    for glob in ${areas[$i]#*|}; do
      # shellcheck disable=SC2053 # the glob is meant to match
      if [[ $path == $glob ]]; then
        areaOf[$path]=$i
        printf '%s\n' "$path" >>"$work/files-$i"
        continue 3
      fi
    done
  done
  unassigned+=("$path")
done < <(git diff --no-renames --name-only "$base" "$tip")
if ((${#unassigned[@]})); then
  printf 'reshape: no area matches these paths; add them to an area in %s:\n' "$0" >&2
  printf '  %s\n' "${unassigned[@]}" >&2
  exit 1
fi

isArea() {
  local area
  for area in "${areas[@]}"; do [[ $1 == "${area%%|*}" ]] && return 0; done
  return 1
}

export GIT_INDEX_FILE="$work/index"
git read-tree "$base"
parent=$base
for i in "${!areas[@]}"; do
  [[ -s $work/files-$i ]] || continue
  subject=${areas[$i]%%|*}
  mapfile -t files <"$work/files-$i"
  # This area's message from the last reshape, if any, plus each other commit that touched it.
  message=$subject
  while read -r c s; do
    [[ $s == "$subject" ]] && message=$(git log -1 --format=%B "$c") && break
  done < <(git log --format='%H %s' "$base..$tip")
  folded=""
  while read -r c s; do
    isArea "$s" || folded+=$'\n'"- $s"
  done < <(git log --reverse --format='%H %s' "$base..$tip" -- "${files[@]}")
  if [[ -n $folded ]]; then
    grep -qx 'Folded commits:' <<<"$message" || message+=$'\n\nFolded commits:'
    message+=$folded
  fi
  printf '%s\n' "$message" >"$work/message-$i"
  git restore --source="$tip" --staged --pathspec-from-file="$work/files-$i"
  parent=$(git commit-tree "$(git write-tree)" -p "$parent" -F "$work/message-$i")
done

if [[ $(git rev-parse "$parent^{tree}") != $(git rev-parse "$tip^{tree}") ]]; then
  echo "reshape: the rebuilt tree differs from HEAD's; nothing was moved" >&2
  exit 1
fi
unset GIT_INDEX_FILE
git reset -q --soft "$parent"
git log --oneline "$base..HEAD"
