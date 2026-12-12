/**
 * POSIX ACLs as `getfacl -pnP` prints them, and what they let a process with given ids do: the
 * access check of acl(5), for a process without capabilities.
 */

export interface AclEntry {
  readonly tag: "user" | "group" | "mask" | "other";
  /** A named entry's id; none for `user::`, `group::`, `mask::` and `other::`. */
  readonly id?: number;
  readonly perms: string;
  readonly isDefault: boolean;
}

export interface Acl {
  readonly owner: number;
  readonly group: number;
  readonly entries: ReadonlyArray<AclEntry>;
}

/** getfacl's quoting: `\ooo` for every byte outside printable ASCII, and for the backslash. */
const unquote = (name: string) =>
  Buffer.from(
    name.replace(/\\([0-7]{3})/gu, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    ),
    "latin1",
  ).toString("utf8");

/** Each file's ACL, by the name getfacl printed; a block without owner or group is left out. */
export function parseGetfacl(output: string): ReadonlyMap<string, Acl> {
  const acls = new Map<string, Acl>();
  for (const block of output.split(/\n\s*\n/u)) {
    let file: string | undefined;
    let owner: number | undefined;
    let group: number | undefined;
    const entries: Array<AclEntry> = [];
    for (const raw of block.split("\n")) {
      const line = raw.trim();
      const header = /^# (file|owner|group): (.*)$/u.exec(line);
      if (header !== null) {
        const value = header[2] ?? "";
        if (header[1] === "file") file = unquote(value);
        else if (header[1] === "owner") owner = Number(value);
        else group = Number(value);
        continue;
      }
      // `#effective:` comments follow the entry after a tab.
      const entry = /^(default:)?(user|group|mask|other):([0-9]*):([r-][w-][x-])/u.exec(line);
      if (entry === null) continue;
      entries.push({
        tag: entry[2] as AclEntry["tag"],
        ...(entry[3] === "" ? {} : { id: Number(entry[3]) }),
        perms: entry[4] ?? "---",
        isDefault: entry[1] !== undefined,
      });
    }
    if (file !== undefined && Number.isInteger(owner) && Number.isInteger(group)) {
      acls.set(file, { owner: owner ?? -1, group: group ?? -1, entries });
    }
  }
  return acls;
}

const and = (left: string, right: string) =>
  Array.from(left, (bit, index) => (bit !== "-" && right[index] === bit ? bit : "-")).join("");
const or = (left: string, right: string) =>
  Array.from(left, (bit, index) => (bit !== "-" ? bit : (right[index] ?? "-"))).join("");

/**
 * Every permission (`rwx`, `-` where denied) a process with `uid` and groups `gids` gets on the
 * file: owner, else a named user entry, else the matching group entries, else other. Within a
 * class, the mask limits every entry but the owner's and other's.
 */
export function aclAccess(
  acl: Acl,
  who: { readonly uid: number; readonly gids: ReadonlyArray<number> },
): string {
  const access = acl.entries.filter((entry) => !entry.isDefault);
  const find = (tag: AclEntry["tag"], id?: number) =>
    access.find((entry) => entry.tag === tag && entry.id === id)?.perms;
  const mask = find("mask");
  const masked = (perms: string) => (mask === undefined ? perms : and(perms, mask));
  if (who.uid === acl.owner) return find("user") ?? "---";
  const named = find("user", who.uid);
  if (named !== undefined) return masked(named);
  const groups = access.filter(
    (entry) =>
      entry.tag === "group" &&
      (entry.id === undefined ? who.gids.includes(acl.group) : who.gids.includes(entry.id)),
  );
  if (groups.length > 0) {
    return groups.reduce((granted, entry) => or(granted, masked(entry.perms)), "---");
  }
  return find("other") ?? "---";
}

/** Where a lookup of a path goes: each directory it searches, in order, and the file it ends at. */
export interface PathLookup {
  readonly directories: ReadonlyArray<string>;
  readonly file: string;
}

const MAX_SYMLINKS = 40;

/**
 * Looks `file` up as the kernel does, following every symlink on the way, the last one too (as a
 * connect does): a link's target replaces it, from `/` or from the link's folder, and `..` steps up
 * from where the walk is. `links` holds what is known of each real path met, its target, or
 * `null` when it is no link; the first path it lacks comes back as `unknown`, to look at and retry.
 */
export function lookupPath(
  file: string,
  links: ReadonlyMap<string, string | null>,
): PathLookup | { readonly unknown: string } | { readonly loop: string } {
  const split = (text: string) => text.split("/").filter((part) => part !== "" && part !== ".");
  const at = (parts: ReadonlyArray<string>) => `/${parts.join("/")}`;
  const directories: Array<string> = [];
  let current: Array<string> = [];
  const pending = split(file);
  let followed = 0;
  while (pending.length > 0) {
    const part = pending.shift() ?? "";
    // Every step, `..` included, searches the directory it starts from.
    const directory = at(current);
    if (!directories.includes(directory)) directories.push(directory);
    if (part === "..") {
      current = current.slice(0, -1);
      continue;
    }
    const next = [...current, part];
    const target = links.get(at(next));
    if (target === undefined) return { unknown: at(next) };
    if (target === null) {
      current = next;
      continue;
    }
    if (++followed > MAX_SYMLINKS) return { loop: file };
    pending.unshift(...split(target));
    if (target.startsWith("/")) current = [];
  }
  return { directories, file: at(current) };
}

/**
 * Whether a process with `who`'s ids can use the file a lookup ends at by their ACLs: search on
 * every directory it passes, and `need` on the file (`w` connects to a socket, `x` enters a
 * directory). The first refusal names where it stops; an unreadable ACL counts as reachable.
 */
export function reachable(
  lookup: PathLookup,
  acls: ReadonlyMap<string, Acl>,
  who: { readonly uid: number; readonly gids: ReadonlyArray<number> },
  need: "w" | "x",
): { readonly reached: boolean; readonly stop: string } {
  const steps = [
    ...lookup.directories.map((step) => ({ step, wanted: "x" })),
    { step: lookup.file, wanted: need },
  ];
  for (const { step, wanted } of steps) {
    const acl = acls.get(step);
    if (acl === undefined) return { reached: true, stop: `${step}: unreadable` };
    const access = aclAccess(acl, who);
    if (!access.includes(wanted)) return { reached: false, stop: `${step}: ${access}` };
  }
  return { reached: true, stop: lookup.file };
}

/** The subordinate range `/etc/subuid` or `/etc/subgid` gives a user, by name or uid, first line. */
export function subidRange(
  text: string,
  user: { readonly name: string | null; readonly uid: number },
): { readonly start: number; readonly count: number } | undefined {
  for (const line of text.split("\n")) {
    const [owner = "", start = "", count = ""] = line.trim().split(":");
    if (owner !== user.name && owner !== String(user.uid)) continue;
    if (!/^[0-9]+$/u.test(start) || !/^[0-9]+$/u.test(count)) return undefined;
    return { start: Number(start), count: Number(count) };
  }
  return undefined;
}
