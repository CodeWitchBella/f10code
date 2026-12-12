/**
 * The root half of `vm install-jailer`: it prints a POSIX sh script for the user to read and pipe
 * into `sudo sh`, so no Node code ever runs as root. Every value is baked in when it's printed, and
 * the script downloads and checks the pinned release itself. It saves the matching uninstall
 * script, which `vm uninstall-jailer` points to.
 */
import { FIRECRACKER_VERSION, PINNED_FILES } from "./guestImage.ts";
import {
  BUS_POLICY_DIRECTORY,
  BUS_POLICY_FILE,
  FIRST_UID_PREFIX,
  JAILED_STATE_ROOT,
  JAILED_USER_FOLDERS,
  JAILED_UID_RANGES,
  JAILER_DIRECTORY,
  jailedRoot,
  jailedUnitTemplate,
  jailerVersion,
  LAST_UID_PREFIX,
  POLKIT_RULES_DIRECTORY,
  polkitRulesFile,
  renderBusPolicy,
  renderJailedUnit,
  renderPolkitRules,
  renderSelinuxModule,
  SELINUX_MODULE,
  SELINUX_MODULE_FILE,
  SYSTEMD_SYSTEM_DIRECTORY,
  UID_PREFIX_PLACEHOLDER,
  VM_UID_BLOCK,
} from "./jailer.ts";

export interface JailerScriptUser {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
}

// The script uses the name unquoted, and polkit matches it as a string: anything a shell or the
// rules file would read differently is refused rather than escaped.
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u;
const isId = (value: number) => Number.isSafeInteger(value) && value > 0;

/** The account a script is printed for, from its passwd entry; never root. */
export const jailerScriptUser = (input: JailerScriptUser): JailerScriptUser | undefined =>
  USER_NAME.test(input.name) && input.name !== "root" && isId(input.uid) && isId(input.gid)
    ? { name: input.name, uid: input.uid, gid: input.gid }
    : undefined;

const paths = (uid: number) => ({
  root: jailedRoot(JAILED_STATE_ROOT, uid),
  unit: `${SYSTEMD_SYSTEM_DIRECTORY}/${jailedUnitTemplate(uid)}`,
  rule: `${POLKIT_RULES_DIRECTORY}/${polkitRulesFile(uid)}`,
  busPolicy: `${BUS_POLICY_DIRECTORY}/${BUS_POLICY_FILE}`,
  selinuxModule: `${JAILER_DIRECTORY}/${SELINUX_MODULE_FILE}`,
});

/** Quoted, so the shell expands nothing in `content`. */
const heredoc = (content: string) => `<<'F10_EOF'\n${content}F10_EOF`;

const VM_STATES = "active,activating,deactivating,reloading";

/**
 * What both scripts start with: a fixed environment, the baked account, and the checks on it.
 * The braces make the shell read all of it before running any of it: piped into `sudo sh`, a cut-off
 * script runs nothing and no command it runs can read the rest as its own input, and the uninstall
 * script can delete its own file.
 */
const preamble = (command: string, user: JailerScriptUser, stale: string) => `{
set -eu
PATH=/usr/bin:/usr/sbin
export PATH
umask 022
cd /

user=${user.name}
uid=${user.uid}
gid=${user.gid}
root=${paths(user.uid).root}
libexec=${JAILER_DIRECTORY}
ranges=${JAILED_UID_RANGES}

fail() {
  printf '${command}: %s\\n' "$1" >&2
  exit 1
}

# --- Checks -------------------------------------------------------------------------------------
[ "$(/usr/bin/id -u)" = 0 ] || fail "run this as root, with sudo sh."
# The unit runs as the uid and gid, and the polkit rule names the user: all must be one account's.
[ "$(/usr/bin/id -u -- "$user" 2>/dev/null)" = "$uid" ] &&
  [ "$(/usr/bin/id -g -- "$user" 2>/dev/null)" = "$gid" ] ||
  fail "$user is no longer uid $uid with group $gid: ${stale}"
running=$(/usr/bin/systemctl list-units --plain --no-legend --state=${VM_STATES} \\
  'f10-vm-${user.uid}@*.service')
[ -z "$running" ] || fail "jailed VMs are running:
$running
Stop them first (Stop VM, or stop F10 Code), then run this again."

# --- Helpers ------------------------------------------------------------------------------------

# shadow-utils' lock on /etc/subuid or /etc/subgid, removed on any exit.
held=
release() {
  if [ -n "$held" ]; then /usr/bin/rm -f -- "$held"; fi
  held=
}
trap release EXIT
trap 'exit 1' HUP INT TERM

# Writes standard input to $1, root's with mode $2, through a new file beside it renamed over it,
# so nothing ever reads half of it.
put() {
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/rm -f -- "$pending"
  /usr/bin/cat >"$pending"
  /usr/bin/chown -- 0:0 "$pending"
  /usr/bin/chmod -- "$2" "$pending"
  /usr/bin/mv -f -T -- "$pending" "$1"
}

# Holds the lock every user's install and uninstall take for the registry and the subid files.
lock_ranges() {
  exec 9>>"$ranges.lock"
  /usr/bin/flock 9
}

# Takes $1's lock as shadow-utils (useradd, usermod) does: a link named $1.lock to a file holding
# the pid, which fails while another holds it.
lock_shadow() {
  mine="$1.$$"
  printf '%s' "$$" >"$mine"
  tries=0
  until /usr/bin/ln -- "$mine" "$1.lock" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 5 ]; then
      /usr/bin/rm -f -- "$mine"
      fail "$1.lock is held: another program is changing $1. Run this again once it's done, or remove $1.lock if nothing is."
    fi
    /usr/bin/sleep 1
  done
  held="$1.lock"
  /usr/bin/rm -f -- "$mine"
}

# Leaves $1 (/etc/subuid or /etc/subgid) with exactly the line $2 for f10-vm-$user, or none when
# $2 is empty, keeping every other line. A new file renamed over it keeps its owner, mode and label.
subids() {
  [ -f "$1" ] || [ -n "$2" ] || return 0
  lock_shadow "$1"
  current=
  if [ -f "$1" ]; then current=$(/usr/bin/awk -F: -v name="f10-vm-$user" '$1 == name' "$1"); fi
  if [ "$current" = "$2" ]; then
    release
    return 0
  fi
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/rm -f -- "$pending"
  {
    if [ -f "$1" ]; then /usr/bin/awk -F: -v name="f10-vm-$user" '$1 != name' "$1"; fi
    if [ -n "$2" ]; then printf '%s\\n' "$2"; fi
  } >"$pending"
  if [ -f "$1" ]; then
    /usr/bin/chown -- "$(/usr/bin/stat -c '%u:%g' -- "$1")" "$pending"
    /usr/bin/chmod -- "$(/usr/bin/stat -c '%a' -- "$1")" "$pending"
  else
    /usr/bin/chown -- 0:0 "$pending"
    /usr/bin/chmod -- 0644 "$pending"
  fi
  /usr/bin/mv -f -T -- "$pending" "$1"
  release
  if [ -e /sys/fs/selinux/enforce ]; then /usr/sbin/restorecon -- "$1"; fi
}
`;

/**
 * Relabels the jailed state by the loaded policy: what root owns by root, never recursively, and
 * the user's folders recursively as the user, so a link swapped in mid-walk is followed with their
 * rights only. A file the user can't relabel is reported, not fatal.
 */
const relabelHelper = (user: JailerScriptUser) => {
  const stores = JAILED_USER_FOLDERS.map((folder) => `"$root/${folder}"`).join(" ");
  return `# Labels ${JAILED_STATE_ROOT} and $user's folders in it by the SELinux policy now loaded.
relabel() {
  for folder in ${JAILED_STATE_ROOT} "$ranges" "$ranges.lock" "$root" "$root/threads" "$root/slots" \\
    "$root/VERSION" ${jailerUninstallPath(user.uid)}; do
    if [ -e "$folder" ] && [ ! -L "$folder" ]; then /usr/sbin/restorecon -- "$folder"; fi
  done
  set --
  for folder in "$root"/threads/* "$root"/slots/* ${stores}; do
    if [ -d "$folder" ] && [ ! -L "$folder" ]; then set -- "$@" "$folder"; fi
  done
  if [ "$#" -gt 0 ]; then
    /usr/sbin/runuser -u "$user" -- /usr/sbin/restorecon -R -- "$@" ||
      echo "Some of $user's files under $root kept an old SELinux label." >&2
  fi
}
`;
};

/**
 * Installs or updates `user`'s jailed VM setup. Idempotent: every file is replaced and every
 * folder's owner and mode set again; the per-user `VERSION`, which vouches for the rest, comes last.
 */
export const renderInstallJailerScript = (user: JailerScriptUser) => {
  const { root, unit, rule, busPolicy, selinuxModule } = paths(user.uid);
  const { firecracker, jailer } = PINNED_FILES;
  return `#!/bin/sh
# F10 Code's jailed VM setup for ${user.name} (uid ${user.uid}, gid ${user.gid}), Firecracker ${FIRECRACKER_VERSION}.
#
# Printed by \`vm install-jailer\`, which ran as ${user.name}; only this script runs as root. Read it,
# then run it with sudo sh. It installs:
#   - ${JAILER_DIRECTORY}: Firecracker and its jailer, downloaded and checked against pinned sha256s
#   - ${root}: root's, with root's slots/ and threads/ and ${user.name}'s own stores
#   - ${JAILED_UID_RANGES}, /etc/subuid and /etc/subgid: a block of ${VM_UID_BLOCK} uids and gids reserved
#     for ${user.name}'s VMs, so nothing else on this host uses them
#   - ${unit}: one VM per 5-digit slot, started by the jailer as root, which
#     runs Firecracker as the slot's own uid from that block
#   - ${rule}: lets only ${user.name} start, stop and clean those units
#   - ${busPolicy}: lets the system bus pass CleanUnit on to polkit
#   - with SELinux on, the policy module ${SELINUX_MODULE}: lets polkitd check the unit template exists,
#     and gives ${JAILED_STATE_ROOT} a type of its own, which systemd may remove a deleted slot's
#     directory of; ${user.name}'s files there are relabelled as ${user.name}
# Running it again updates the setup and keeps the reserved uids. It refuses while ${user.name}'s jailed VMs
# run. It takes no arguments, and runs nothing until it's all read.
${preamble("install-jailer", user, "print this script again.")}# The pinned release is x86_64's: elsewhere its binaries would pass their checks and never run.
[ "$(/usr/bin/uname -m)" = x86_64 ] || fail "jailed VMs run on x86_64 only, and this host is $(/usr/bin/uname -m)."

# --- Install helpers: each acts only in a folder root owns ------------------------------------

# Makes the folder $1, owned by $2:$3 with mode $4, or sets an existing one's owner and mode.
# Its parent is root's, so nothing swaps it meanwhile; a link or file in its place is refused.
directory() {
  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -d "$1" ]; }; then
    fail "$1 is not a folder: move it away, then run this again."
  fi
  if [ ! -d "$1" ]; then /usr/bin/mkdir -m "$4" -- "$1"; fi
  /usr/bin/chown -h -- "$2:$3" "$1"
  /usr/bin/chmod -- "$4" "$1"
}

# Installs the binary $2 as $1, root's with mode 0755, the same way.
binary() {
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/rm -f -- "$pending"
  /usr/bin/install -o 0 -g 0 -m 0755 -- "$2" "$pending"
  /usr/bin/mv -f -T -- "$pending" "$1"
}

${relabelHelper(user)}
# --- Download and check the pinned binaries ----------------------------------------------------
[ -x /usr/bin/curl ] || fail "/usr/bin/curl is missing: install curl, then run this again."
work=$(/usr/bin/mktemp -d /tmp/f10-vm-jailer.XXXXXXXXXX)
trap '/usr/bin/rm -rf -- "$work"; release' EXIT
echo "Downloading ${firecracker.url}"
/usr/bin/curl --proto =https --proto-redir =https --fail --silent --show-error --location \\
  --output "$work/firecracker" ${firecracker.url}
echo "Downloading ${jailer.url}"
/usr/bin/curl --proto =https --proto-redir =https --fail --silent --show-error --location \\
  --output "$work/jailer" ${jailer.url}
/usr/bin/sha256sum --check --quiet --strict <<EOF
${firecracker.sha256}  $work/firecracker
${jailer.sha256}  $work/jailer
EOF

# --- Binaries -----------------------------------------------------------------------------------
directory "$libexec" 0 0 0755
binary "$libexec/jailer" "$work/jailer"
# The jailer names the jail after the exec file's name, which must be exactly this.
binary "$libexec/firecracker" "$work/firecracker"
put "$libexec/VERSION" 0644 ${heredoc(jailerVersion())}

# --- Folders ------------------------------------------------------------------------------------
directory ${JAILED_STATE_ROOT} 0 0 0755
directory "$root" 0 0 0755
# Root's: a user who owned them could swap a VM's folder for a symlink before the jailer, as root,
# chowns it. threads/ holds VMs from before slots, which F10 Code moves into slots/ as they start.
directory "$root/threads" 0 0 0755
directory "$root/slots" 0 0 0755
# ${user.name}'s own: everything linked into a slot comes from them, and the map of slots.
${JAILED_USER_FOLDERS.map((folder) => `directory "$root/${folder}" "$uid" "$gid" 0700`).join("\n")}
# What removes this setup, saved with it so the two always match.
put ${jailerUninstallPath(user.uid)} 0644 ${heredoc(renderUninstallJailerScript(user))}

# --- The uids of $user's VMs: prefix * ${VM_UID_BLOCK} + slot ------------------------------------------
lock_ranges
prefix=
if [ -f "$ranges" ]; then
  prefix=$(/usr/bin/awk -v uid="$uid" '$1 == uid { print $2; exit }' "$ranges")
fi
if [ -z "$prefix" ]; then
  # The first block that holds no account's or group's id and meets no other subordinate id range
  # or reserved block. Each line below is a range of ids, its start and its length.
  prefix=$(
    {
      /usr/bin/getent passwd | /usr/bin/awk -F: '{ print $3, 1 }'
      /usr/bin/getent group | /usr/bin/awk -F: '{ print $3, 1 }'
      for file in /etc/subuid /etc/subgid; do
        if [ -f "$file" ]; then
          /usr/bin/awk -F: -v name="f10-vm-$user" '$1 != name && NF >= 3 { print $2, $3 }' "$file"
        fi
      done
      if [ -f "$ranges" ]; then /usr/bin/awk '{ print $2 * ${VM_UID_BLOCK}, ${VM_UID_BLOCK} }' "$ranges"; fi
    } | /usr/bin/awk -v first=${FIRST_UID_PREFIX} -v last=${LAST_UID_PREFIX} -v block=${VM_UID_BLOCK} '
      $2 > 0 {
        p = int($1 / block)
        if (p < first) p = first
        for (; p <= last && p * block < $1 + $2; p++) taken[p] = 1
      }
      END { for (p = first; p <= last; p++) if (!(p in taken)) { print p; exit } }'
  )
  [ -n "$prefix" ] ||
    fail "no block of ${VM_UID_BLOCK} uids from ${FIRST_UID_PREFIX * VM_UID_BLOCK} to ${(LAST_UID_PREFIX + 1) * VM_UID_BLOCK - 1} is free of accounts, groups and subordinate ids."
  { if [ -f "$ranges" ]; then /usr/bin/cat -- "$ranges"; fi; echo "$uid $prefix"; } | put "$ranges" 0644
fi
case "$prefix" in
  [0-9][0-9][0-9][0-9][0-9]) ;;
  *) fail "$ranges has no valid prefix for uid $uid: remove its line, then run this again." ;;
esac
[ "$prefix" -ge ${FIRST_UID_PREFIX} ] && [ "$prefix" -le ${LAST_UID_PREFIX} ] ||
  fail "$ranges has no valid prefix for uid $uid: remove its line, then run this again."
# Container tools and useradd then hand out none of these ids. f10-vm-$user is no account, so
# newuidmap grants the range to no one.
subids /etc/subuid "f10-vm-$user:$((prefix * ${VM_UID_BLOCK})):${VM_UID_BLOCK}"
subids /etc/subgid "f10-vm-$user:$((prefix * ${VM_UID_BLOCK})):${VM_UID_BLOCK}"
exec 9>&-

# --- The unit template with that prefix, its polkit rule and the bus policy ---------------------
/usr/bin/sed "s/${UID_PREFIX_PLACEHOLDER}/$prefix/g" <<'F10_EOF' | put ${unit} 0644
${renderJailedUnit({ uid: user.uid, prefix: UID_PREFIX_PLACEHOLDER })}F10_EOF
put ${rule} 0644 ${heredoc(renderPolkitRules({ uid: user.uid, user: user.name }))}
put ${busPolicy} 0644 ${heredoc(renderBusPolicy())}

# --- SELinux, when on: the policy module, then labels by it ------------------------------------
selinux=no
if [ -e /sys/fs/selinux/enforce ]; then
  selinux=yes
  put ${selinuxModule} 0644 ${heredoc(renderSelinuxModule())}
  /usr/sbin/semodule -i ${selinuxModule}
  /usr/sbin/restorecon -- "$libexec" "$libexec/jailer" "$libexec/firecracker" "$libexec/VERSION" \\
    ${selinuxModule} ${unit} ${rule} ${busPolicy}
  relabel
fi

# --- Reload: systemd reads the template, and the bus its policy, only when told to --------------
/usr/bin/systemctl daemon-reload
/usr/bin/busctl call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ReloadConfig

# --- Last, the marker F10 Code trusts the rest by -----------------------------------------------
put "$root/VERSION" 0644 ${heredoc(jailerVersion())}
if [ "$selinux" = yes ]; then /usr/sbin/restorecon -- "$root/VERSION"; fi

echo "Set up jailed VMs for $user (uid $uid):"
echo "  $libexec/jailer, $libexec/firecracker and $libexec/VERSION"
echo "  $root, with root's slots/ and threads/, and $user's ${JAILED_USER_FOLDERS.join(", ")}"
echo "  uids and gids $((prefix * ${VM_UID_BLOCK}))-$((prefix * ${VM_UID_BLOCK} + ${VM_UID_BLOCK - 1})) for $user's VMs, in $ranges, /etc/subuid and /etc/subgid"
echo "  ${unit}"
echo "  ${rule}"
echo "  ${busPolicy}"
if [ "$selinux" = yes ]; then echo "  SELinux policy module ${SELINUX_MODULE}"; fi
echo "  ${jailerUninstallPath(user.uid)}, which removes it all again"
echo "VMs start jailed from their next start, and F10 Code now refuses to run them unjailed."
}
`;
};

/** Where the install script saves the uninstall script it matches. */
export const jailerUninstallPath = (uid: number) => `${paths(uid).root}/uninstall`;

/**
 * Removes `user`'s jailed VM setup, polkit rule first. The user's folders are emptied as the user
 * (a link swapped in mid-walk is followed with their rights only), then removed by root by name; the
 * template, which systemd may need to clean a slot, and the reserved uids go after. Saved beside the
 * disks by the install it matches, so it outlives `--keep-data`.
 */
export const renderUninstallJailerScript = (user: JailerScriptUser) => {
  const { root, unit, rule, busPolicy, selinuxModule } = paths(user.uid);
  const stores = JAILED_USER_FOLDERS.map((folder) => `"$root/${folder}"`).join(" ");
  const self = jailerUninstallPath(user.uid);
  return `#!/bin/sh
# Removes F10 Code's jailed VM setup for ${user.name} (uid ${user.uid}). The jailer and Firecracker
# in ${JAILER_DIRECTORY}, ${busPolicy} and the SELinux module ${SELINUX_MODULE} go too,
# unless another user's setup still uses them.
#
# Saved by the install script as ${self}; run it with sudo sh. With no arguments it
# refuses while ${root} holds a jailed VM's disk: --yes deletes them, --keep-data keeps them.
# It runs nothing until it's all read.
${preamble("uninstall-jailer", user, "this script is for that account.")}case "$#:\${1-}" in
  0:) data=refuse ;;
  1:--yes) data=delete ;;
  1:--keep-data) data=keep ;;
  *) fail "it takes --yes to delete the jailed VMs' disks, or --keep-data to keep them, and nothing else." ;;
esac
if [ "$data" = refuse ]; then
  for thread in "$root"/threads/* "$root"/slots/*; do
    if [ -e "$thread" ] || [ -L "$thread" ]; then
      fail "this would delete $root, with your jailed VMs' disks. Run it again with --yes to delete them, or with --keep-data to keep them."
    fi
  done
fi

${relabelHelper(user)}
# --- The polkit rule first, so none of the user's VMs starts again, then the marker ---------------
/usr/bin/rm -f -- ${rule}
# One started since the check above: F10 Code could no longer stop it.
/usr/bin/systemctl stop 'f10-vm-${user.uid}@*.service'
/usr/bin/rm -f -- "$root/VERSION"

if [ "$data" = keep ]; then
  echo "Kept $root. Its VM folders are $user's, in a folder only root can change: install again"
  echo "to use them, or run sudo sh ${self} --yes to delete them."
else
  # --- The user's folders: emptied as ${user.name}, then removed by root by name --------------------
  set --
  for folder in "$root"/threads/* ${stores}; do
    if [ -d "$folder" ] && [ ! -L "$folder" ]; then set -- "$@" "$folder"; fi
  done
  if [ "$#" -gt 0 ]; then
    /usr/sbin/runuser -u "$user" -- /usr/bin/find "$@" -xdev -mindepth 1 -delete
    /usr/bin/rmdir -- "$@"
  fi
  # A slot can also hold what its VM's own uid made, which $user can't remove: then systemd removes
  # the slot's state directory as root, never following links, by the template still loaded. After
  # --keep-data the template is gone, and the slot is kept and reported below.
  for slot in "$root"/slots/*; do
    if [ -d "$slot" ] && [ ! -L "$slot" ]; then
      /usr/sbin/runuser -u "$user" -- /usr/bin/find "$slot" -xdev -mindepth 1 -delete 2>/dev/null || :
      if ! /usr/bin/rmdir -- "$slot" 2>/dev/null; then
        case "\${slot##*/}" in
          [0-9][0-9][0-9][0-9][0-9])
            /usr/bin/systemctl clean --what=state "f10-vm-$uid@\${slot##*/}.service" || :
            ;;
        esac
      fi
    fi
  done
  /usr/bin/rm -f -- ${self}
  # Something F10 Code didn't make keeps its folder, without stopping the rest of the removal.
  kept=
  for folder in "$root/slots" "$root/threads" "$root"; do
    if [ -d "$folder" ] && ! /usr/bin/rmdir -- "$folder"; then
      kept=$folder
      break
    fi
  done
  if [ -z "$kept" ]; then
    echo "Deleted $root, with the jailed VMs' disks."
  else
    echo "Deleted the jailed VMs' disks, but kept $kept: it holds files F10 Code didn't put there." >&2
  fi
fi

# --- The template, now that nothing needs it, then the uids reserved for it ---------------------
/usr/bin/rm -f -- ${unit}
if [ -d ${JAILED_STATE_ROOT} ]; then
  lock_ranges
  if [ -f "$ranges" ]; then
    /usr/bin/awk -v uid="$uid" '$1 != uid' "$ranges" | put "$ranges" 0644
  fi
fi
subids /etc/subuid ""
subids /etc/subgid ""

# --- Shared by every user's setup: removed with the last one -------------------------------------
shared=no
for template in ${SYSTEMD_SYSTEM_DIRECTORY}/f10-vm-[0-9]*@.service; do
  if [ -e "$template" ]; then shared=yes; fi
done
if [ "$shared" = no ]; then
  /usr/bin/rm -f -- ${busPolicy}
  # After every polkit rule, whose template check it serves.
  if [ -e ${selinuxModule} ] && [ -x /usr/sbin/semodule ]; then
    /usr/sbin/semodule -r ${SELINUX_MODULE}
    # What's kept goes back to the labels the policy now gives it.
    if [ -d ${JAILED_STATE_ROOT} ]; then relabel; fi
  fi
  if [ ! -s "$ranges" ]; then /usr/bin/rm -f -- "$ranges" "$ranges.lock"; fi
  # Only the jailer's own files: the launcher's root install (vm install-launcher) shares the folder.
  /usr/bin/rm -f -- "$libexec/jailer" "$libexec/firecracker" "$libexec/VERSION" ${selinuxModule} \
    "$libexec/.jailer.f10-new" "$libexec/.firecracker.f10-new" "$libexec/.VERSION.f10-new"
  /usr/bin/rmdir -- "$libexec" 2>/dev/null || :
  /usr/bin/rmdir -- ${JAILED_STATE_ROOT} 2>/dev/null || :
fi

/usr/bin/systemctl daemon-reload
/usr/bin/busctl call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ReloadConfig

echo "Removed the jailed VM setup of $user (uid $uid)."
if [ "$shared" = no ]; then echo "Removed the jailer from $libexec, and ${busPolicy}, unused by anyone else."; fi
}
`;
};
