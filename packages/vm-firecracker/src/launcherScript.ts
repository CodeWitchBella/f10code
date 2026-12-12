/**
 * The root step `isolated` VMs need on Ubuntu, printed as a POSIX sh script to pipe into `sudo sh`:
 * it adds F10 Code's apt repository and installs the `f10code-vm-launcher` package (the launcher,
 * its AppArmor profile granting `userns`, a udev rule opening /dev/kvm to every uid, and uidmap
 * and acl), which `apt upgrade` then keeps current.
 */
import { WEBSITE_URL } from "@t3tools/shared/distribution";

import { LAUNCHER_PACKAGE, SYSTEM_VM_DIRECTORY } from "./launcher.ts";

export const APT_REPOSITORY_URL = `${WEBSITE_URL}/apt`;
export const APT_KEYRING_PATH = "/usr/share/keyrings/f10code-archive-keyring.gpg";
export const APT_SOURCE_PATH = "/etc/apt/sources.list.d/f10code.sources";

/** The apt suite of each release track. */
export type AptTrack = "stable" | "nightly";

/**
 * F10 Code's apt signing key, exactly as `packaging/apt/f10code-archive-keyring.asc` (a test
 * keeps them equal). Undefined while that file is a placeholder: the script then refuses to run.
 * The server's bundle can't read repository files, so the key lives here as well.
 */
export const APT_ARCHIVE_KEY: string | undefined = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mQINBGsdlI8BEADucWN19F8Tv5nAC065EPHCXlY1yQJl/RpiUGlVTnl3SCVdqdMi
QifDNHwAMOjUcD+mLB7vgwUeZlziabRZHH2HZCI4LaoNOgPbt93TN88Z7KcLcRqV
Nu4aZf5N7PWS+o4JzXa4Rs8BfkETwXZl37DZWkQZbIlq6HNiRpi4lFHK3KjrM9m0
0bkO6nAMk+A3yu2dhGLpnkJMjBkzHTagR/E7ATZuxkPn2zAxSzSbF6u4JNbaQjgQ
pijvBMXzvq+nZdmhve2Zogi3bMQotDiYe9jibJGqSAfaWIph8AbKYclSBQuxU6bG
zjdHGXPfrjcE1CEHw1a4w2umK30ZCcr5X8LcrXuugGetk6h5TkqSG75Znu06n+18
ygzJ+HRzupxapWqOWjPVt9QJlhPi1OyRk5JNL4UbP0ph9cupg60X5KwFLEQp6yQg
A6FbB7VyOazYw0aV72jPoqZNP/0O6adrmtfalbyaNNVHvw0VVjHvzPTIBwzoTIG6
jrockctfYKADoy6l7j+HbNtwj3+m5zEYPlHBeC2zAQby450G5x0711Cj+IPdcu2A
vN3wWhY1IhRf8e7Vyhk2yqFHMge/lNyIPBsAmY3snFR4Br6plcsntixmV3ZVt2J5
zW6t5BNFjUNTf4tYlCymifoJtHQuFfH/p5n43LdxIzS9dRfnn+vQL6IOEQARAQAB
tB5GMTAgQ29kZSBhcHQgPGFwdEBmMTBjb2RlLmFwcD6JAlEEEwEKADsWIQR/2RuW
oUlwnth3eQnvydP8+FkBBAUCax2UjwIbAwULCQgHAgIiAgYVCgkICwIEFgIDAQIe
BwIXgAAKCRDvydP8+FkBBKjoD/92lCPSxjxjcJKTYuxrcd+f9SvAAAzE7JSBYllt
SVwiFtwavV6vznxJOe6ZkWjLMAFV4gIHkBV9CmD8o3BOFRoyg1AVUStXyLAU9bfZ
2dd5TrzfPZaRHNwUqoEPLmolnCX0DWEfyVxBgF7gTDRVPL5b+xhC931kDh31lh3R
XXGrjKL3g6E+No2dEzP0/fkDk+TWN1I5PI+WGA1WCYIiztRQ+0ODVtf4stSuslSl
pmp24OUsqANJ0ghM7Z2p9nuzJ3o22460RKh5T/Vd6ZTiHalCUKxZbAqPaeUJEKTs
LNafR7/0pbNwGJQpkKzUUrr+DS45rD4nSxLjv/WauGlXBYgeP4KHmagZzdxi9yFL
Q0wEYQd3DaEDZV8GfOVFAYLjbEb4yBREllVDaNZyE4Iz71dC/LRIlgOrtOLp7L33
n7pXRs55g1jJgAvulbKHMhl4klQefpjde/ZnQbZK2YU1EO/VRlf1W1QtCuaRLwf+
Dy86Ylth83KUxYe80Q3zR9ahKg276brse4jQrSS5ksfvsc5YN31gQdmP48ffuZrY
y/UdMOngOtQxbHRXErQCatbuJGUkSgQl7yMwxr3SCUqSjKFlA8XaiC2ilIT6sr04
yK3INviKCKQJFVFEW2z83C1tnQ2PF5hhGbTdg4xIC4w+zN3iBhKS9ozeQ+0g+4KG
Y+13Fw==
=sM/Z
-----END PGP PUBLIC KEY BLOCK-----
`;

/** An ASCII-armored key's body, which is the binary keyring Signed-By wants, base64-encoded. */
export const dearmoredBase64 = (armored: string) => {
  const lines = armored.split("\n").map((line) => line.trim());
  const body = lines.slice(lines.indexOf("") + 1);
  const end = body.findIndex((line) => line.startsWith("-----END"));
  // Base64 lines never start with "="; the armor's checksum line does.
  return body
    .slice(0, end)
    .filter((line) => line !== "" && !line.startsWith("="))
    .join("\n");
};

export const renderAptSource = (track: AptTrack) => `Types: deb
URIs: ${APT_REPOSITORY_URL}
Suites: ${track}
Components: main
Signed-By: ${APT_KEYRING_PATH}
`;

/** Quoted, so the shell expands nothing in `content`. */
const heredoc = (content: string) => `<<'F10_EOF'\n${content}\nF10_EOF`;

/**
 * Both scripts' fixed environment and checks. The braces make the shell read all of it before
 * running any of it: piped into `sudo sh`, a cut-off script runs nothing, and no command it runs
 * can read the rest as its own input.
 */
const preamble = (command: string) => `{
set -eu
PATH=/usr/bin:/usr/sbin
export PATH
umask 022
cd /

fail() {
  printf '${command}: %s\\n' "$1" >&2
  exit 1
}

[ "$(/usr/bin/id -u)" = 0 ] || fail "run this as root, with sudo sh."
[ "$#" = 0 ] || fail "it takes no arguments."
[ -x /usr/bin/apt-get ] || fail "this is for hosts with apt, as Ubuntu and Debian have."
`;

/**
 * Installs or updates the launcher package from F10 Code's apt repository on `track`. Idempotent:
 * the keyring and source are replaced, and apt installs the newest package.
 */
export const renderInstallLauncherScript = (track: AptTrack) => {
  const key = APT_ARCHIVE_KEY;
  return `#!/bin/sh
# F10 Code's rootless VM launcher for Ubuntu and Debian. Read it, then run it with sudo sh. It adds
# F10 Code's apt repository, so apt upgrade keeps the launcher current, and installs its
# ${LAUNCHER_PACKAGE} package:
#   - ${APT_KEYRING_PATH}: the repository's signing key, which apt checks it by
#   - ${APT_SOURCE_PATH}: the repository, on F10 Code's ${track} track
#   - ${LAUNCHER_PACKAGE}: the launcher, and an AppArmor profile that lets it make user
#     namespaces, which Ubuntu otherwise restricts. In effect this lifts the restriction for this
#     host's users: a user's process can ptrace a launcher that user started, or join a user
#     namespace it made, and so hold capabilities in a user namespace, as any process can on Fedora
#     and most distributions. Also a udev rule making /dev/kvm usable by every user, so each VM can
#     run as its own uid, and the uidmap and acl packages, for newuidmap, newgidmap and setfacl.
# sudo apt purge ${LAUNCHER_PACKAGE} removes the package again. Running this again updates the
# setup. It runs nothing until it's all read.
${preamble("install-launcher")}${
    key === undefined
      ? `fail "F10 Code's apt repository has no signing key yet, so the launcher can't be installed."\n`
      : ""
  }
# The launcher package is x86_64's, as VMs are.
[ "$(/usr/bin/uname -m)" = x86_64 ] || fail "VMs run on x86_64 only, and this host is $(/usr/bin/uname -m)."
[ -x /usr/sbin/apparmor_parser ] && [ -d /etc/apparmor.d ] || fail "this is for hosts with AppArmor, as Ubuntu has."

work=$(/usr/bin/mktemp -d /tmp/f10-vm-launch.XXXXXXXXXX)
trap '/usr/bin/rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM

# Writes $work/file to $1, root's with mode 0644, through a new file beside it renamed over it.
put() {
  pending="\${1%/*}/.\${1##*/}.f10-new"
  /usr/bin/install -o 0 -g 0 -m 0644 -- "$work/file" "$pending"
  /usr/bin/mv -f -T -- "$pending" "$1"
}

# --- The repository ------------------------------------------------------------------------------
/usr/bin/base64 -d >"$work/file" ${heredoc(key === undefined ? "" : dearmoredBase64(key))}
/usr/bin/install -d -m 0755 -- ${APT_KEYRING_PATH.slice(0, APT_KEYRING_PATH.lastIndexOf("/"))}
put ${APT_KEYRING_PATH}
/usr/bin/cat >"$work/file" ${heredoc(renderAptSource(track).trimEnd())}
put ${APT_SOURCE_PATH}

# --- The launcher package ------------------------------------------------------------------------
DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get update
# The old script's AppArmor profile becomes the package's conffile without a prompt, edited or not.
DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get install -y -o Dpkg::Options::=--force-confnew ${LAUNCHER_PACKAGE}

echo "Installed ${LAUNCHER_PACKAGE} from ${APT_REPOSITORY_URL} (${track}); apt upgrade keeps it current."
}
`;
};

/** The uninstall script `vm install-launcher` saved before the launcher became a package. */
const LEGACY_UNINSTALL_PATH = `${SYSTEM_VM_DIRECTORY}/uninstall-launcher`;

/** Removes the launcher package; the repository stays, as the app's own package may use it. */
export const renderUninstallLauncherScript = () => `#!/bin/sh
# Removes F10 Code's rootless VM launcher package, ${LAUNCHER_PACKAGE}, with its AppArmor
# profile and /dev/kvm rule. VMs it runs keep running until they stop, without the profile.
# F10 Code's apt repository stays configured. Run it with sudo sh. It runs nothing until it's
# all read.
${preamble("uninstall-launcher")}
if /usr/bin/dpkg -s ${LAUNCHER_PACKAGE} >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get purge -y ${LAUNCHER_PACKAGE}
elif [ -f ${LEGACY_UNINSTALL_PATH} ]; then
  # A launcher the script installed before the package existed.
  /bin/sh ${LEGACY_UNINSTALL_PATH}
else
  echo "${LAUNCHER_PACKAGE} isn't installed."
fi
}
`;
