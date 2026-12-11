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
