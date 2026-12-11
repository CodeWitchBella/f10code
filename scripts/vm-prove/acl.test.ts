import { assert, it } from "@effect/vitest";

import { aclAccess, parseGetfacl } from "./acl.ts";

const VM = { uid: 1879100003, gids: [1879100003] };

it("reads getfacl blocks by file, with numeric ids and without defaults counting for access", () => {
  const acls = parseGetfacl(
    [
      "# file: /var/lib/f10-vm/1000/slots/00003",
      "# owner: 1000",
      "# group: 1000",
      "user::rwx",
      "user:1879100003:--x",
      "group::---",
      "mask::--x",
      "other::---",
      "",
      "# file: /home/a\\040b",
      "# owner: 1000",
      "# group: 1000",
      "# flags: -s-",
      "user::rwx",
      "group::r-x\t#effective:r--",
      "mask::r--",
      "other::---",
      "default:user:1879100003:rwx",
      "",
    ].join("\n"),
  );
  assert.deepStrictEqual([...acls.keys()], ["/var/lib/f10-vm/1000/slots/00003", "/home/a b"]);
  const slot = acls.get("/var/lib/f10-vm/1000/slots/00003");
  assert.strictEqual(slot === undefined ? "" : aclAccess(slot, VM), "--x");
  const home = acls.get("/home/a b");
  assert.strictEqual(home === undefined ? "" : aclAccess(home, VM), "---");
});

it("applies owner, named user under the mask, matching groups under the mask, then other", () => {
  const base = { owner: 1000, group: 1000 };
  const entry = (tag: "user" | "group" | "mask" | "other", perms: string, id?: number) => ({
    tag,
    perms,
    isDefault: false,
    ...(id === undefined ? {} : { id }),
  });
  // Owner wins even over a more generous other.
  assert.strictEqual(
    aclAccess(
      { ...base, owner: VM.uid, entries: [entry("user", "---"), entry("other", "rwx")] },
      VM,
    ),
    "---",
  );
  // Named user, limited by the mask; other never adds to it.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        entries: [
          entry("user", "rwx"),
          entry("user", "rw-", VM.uid),
          entry("group", "---"),
          entry("mask", "r-x"),
          entry("other", "rwx"),
        ],
      },
      VM,
    ),
    "r--",
  );
  // A named group of the process's: its entry under the mask, not other's.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        entries: [
          entry("user", "rwx"),
          entry("group", "---"),
          entry("group", "rwx", VM.gids[0]),
          entry("mask", "-wx"),
          entry("other", "r--"),
        ],
      },
      VM,
    ),
    "-wx",
  );
  // Owning group without a mask: the group bits as they are.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        group: VM.uid,
        entries: [entry("user", "rwx"), entry("group", "r-x"), entry("other", "---")],
      },
      VM,
    ),
    "r-x",
  );
  // No entry matches: other, unmasked.
  assert.strictEqual(
    aclAccess(
      {
        ...base,
        entries: [
          entry("user", "rwx"),
          entry("group", "r-x", 963),
          entry("mask", "---"),
          entry("other", "r--"),
        ],
      },
      VM,
    ),
    "r--",
  );
});
