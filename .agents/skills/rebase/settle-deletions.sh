#!/usr/bin/env bash
# Settles what a rebase stop says about deleted files. Usage, at a stop:
#   settle-deletions.sh OLD_BASE NEW_BASE RESHAPED
# At the stop of the commit that only deletes (reshape.sh's first), every file the fork deleted stays
# deleted, and so does every file upstream added to a folder the fork emptied. Prints how much
# upstream changed in each, for the port check in conflicts.md.
# At any stop, lists the files upstream deleted and the fork edited; those need porting by hand, so
# they stay conflicted. At a later stop a file the fork deleted is only listed, because a missed
# rename could hide a real edit there.
set -euo pipefail

refuse() {
  echo "settle-deletions: $1; nothing was changed" >&2
  exit 2
}
(($# == 3)) || refuse "usage: settle-deletions.sh OLD_BASE NEW_BASE RESHAPED"
for ref in "$@"; do
  git rev-parse --verify --quiet "$ref^{commit}" >/dev/null || refuse "'$ref' is not a commit"
done
old=$1 new=$2 reshaped=$3
cd "$(git rev-parse --show-toplevel)"
git rev-parse --verify --quiet REBASE_HEAD >/dev/null || refuse "no rebase is stopped here"
git merge-base --is-ancestor REBASE_HEAD "$reshaped" ||
  refuse "the stopped commit is not part of $reshaped"
git merge-base --is-ancestor "$new" HEAD || refuse "HEAD is not on $new"

# Folders that exist for the T3 services the fork removed but were not there at OLD_BASE, so
# comparing trees can't find them. infra/state-key deploys the AWS key that seals the relay's and
# upstream's CI cache's deploy secrets.
goneFolders=(infra/state-key)

has() { git cat-file -e "$1:$2" 2>/dev/null; }
change() { git diff --no-renames --shortstat "$old" "$new" -- "$1"; }

deleteOnly=$(git diff --no-renames --diff-filter=d --name-only REBASE_HEAD~ REBASE_HEAD)
declare -A stages=()
while read -r _ _ stage path; do
  stages[$path]+=$stage
done < <(git -c core.quotePath=false ls-files -u)

settled=0 left=0
if ((${#stages[@]})); then
  while IFS= read -r path; do
    case ${stages[$path]} in
      12 | 2 | 1)
        has "$reshaped" "$path" && continue
        if [[ -n $deleteOnly ]]; then
          echo "DECIDE $path: the fork deleted it, and this commit is not the deleting one"
          left=$((left + 1))
          continue
        fi
        git rm -q --cached -- "$path"
        rm -f -- "$path"
        echo "deleted $path:$(change "$path")"
        settled=$((settled + 1))
        ;;
      13)
        echo "PORT $path: $(git log -1 --no-renames --diff-filter=D --format='upstream deleted it in %h %s' "$old..$new" -- "$path")"
        left=$((left + 1))
        ;;
    esac
  done < <(printf '%s\n' "${!stages[@]}" | sort)
fi

arrivals=0
if [[ -z $deleteOnly ]]; then
  mapfile -t emptied < <(comm -23 \
    <(git ls-tree -rd --name-only "$old" | sort) <(git ls-tree -rd --name-only "$reshaped" | sort))
  while IFS= read -r path; do
    has "$old" "$path" && continue
    git rm -q -f -- "$path"
    echo "deleted $path: new upstream, in a folder the fork emptied"
    arrivals=$((arrivals + 1))
  done < <(git --literal-pathspecs ls-files -- "${emptied[@]}" "${goneFolders[@]}" | sort -u)
fi
echo "$settled conflicts settled, $arrivals new upstream files deleted, $left left for you"
