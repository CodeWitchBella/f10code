#!/usr/bin/env node
// Usage: node connect-leftovers.mjs OLD_BASE RESHAPED [TIP]   (TIP defaults to HEAD)
// Lists what upstream brought back of T3 Connect (Clerk, the relay, managed tunnels) in a rebase.
// "Removed" is read from RESHAPED, so what the fork keeps under a relay name isn't reported.
// Exits 1 while a MUST list has entries; a READ list needs reading, not emptying.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "pipe"],
  });
const refuse = (reason) => {
  process.stderr.write(`connect-leftovers: ${reason}\n`);
  process.exit(2);
};
const [oldBase, reshaped, tip = "HEAD", ...rest] = process.argv.slice(2);
if (!oldBase || !reshaped || rest.length > 0)
  refuse("usage: node connect-leftovers.mjs OLD_BASE RESHAPED [TIP]");
for (const ref of [oldBase, reshaped, tip]) {
  try {
    git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  } catch {
    refuse(`'${ref}' is not a commit`);
  }
}
try {
  git("merge-base", "--is-ancestor", oldBase, reshaped);
} catch {
  refuse(`${reshaped} is not built on ${oldBase}`);
}
process.chdir(git("rev-parse", "--show-toplevel").trim());

const filesOf = (ref) =>
  new Set(
    git("ls-tree", "-r", "-z", "--name-only", ref)
      .split("\0")
      .filter((path) => path && !path.startsWith(".repos/")),
  );
const foldersOf = (files) => {
  const folders = new Set();
  for (const path of files)
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
      folders.add(path.slice(0, at));
  return folders;
};
const before = filesOf(oldBase);
const fork = filesOf(reshaped);
const now = filesOf(tip);
const forkFolders = foldersOf(fork);
// infra/state-key is newer than the fork's removal: it deploys the AWS key for the relay's secrets.
const gone = new Set([...foldersOf(before)].filter((folder) => !forkFolders.has(folder)));
gone.add("infra/state-key");
const removed = new Set([...before].filter((path) => !fork.has(path)));

const inGoneFolder = (path) => [...foldersOf([path])].some((folder) => gone.has(folder));
const back = [...now].filter((path) => inGoneFolder(path) || removed.has(path));

// A folder the fork keeps a few files of (the DPoP signer in client-runtime's relay/) still gets
// upstream's new relay code, so new files are listed where the fork deleted half or more.
const siblings = new Map();
for (const path of before) {
  const count = siblings.get(NodePath.posix.dirname(path)) ?? { all: 0, deleted: 0 };
  count.all += 1;
  if (removed.has(path)) count.deleted += 1;
  siblings.set(NodePath.posix.dirname(path), count);
}
const arrivals = [...now].filter((path) => {
  const count = siblings.get(NodePath.posix.dirname(path));
  return !before.has(path) && !fork.has(path) && count && count.deleted * 2 >= count.all;
});

/** The repo path an import specifier in a file means, or undefined for an npm package. */
function targetOf(path, specifier) {
  if (specifier.startsWith("."))
    return NodePath.posix.join(NodePath.posix.dirname(path), specifier);
  if (specifier.startsWith("~/"))
    return `${path.split("/", 2).join("/")}/src/${specifier.slice(2)}`;
  const [, name, subpath] = /^@t3tools\/([^/]+)\/(.+)$/.exec(specifier) ?? [];
  return name && `packages/${name}/src/${subpath}`;
}
const bare = (path) =>
  path.replace(/(?:\/index)?(?:\.(?:ios|android|native|web))?\.[cm]?[jt]sx?$/, "");
const present = new Set([...now].map(bare));
const missing = new Set([...removed].map(bare).filter((path) => !present.has(path)));

const imports = [];
const services = [];
const mentions = new Map();
let path = "";
let line = 0;
// The workspace file keeps upstream's Clerk versions on purpose: nothing installs them.
const skipped = [
  ":!.repos",
  ":!pnpm-lock.yaml",
  ":!pnpm-workspace.yaml",
  ":!apps/*/src/i18n/translations/*",
  ":!apps/marketing",
  ":!apps/docs",
  ":!third-party-licenses",
];
for (const text of git("diff", "--no-renames", "-U0", reshaped, tip, "--", ".", ...skipped).split(
  "\n",
)) {
  if (text.startsWith("+++ ")) path = text.slice(6);
  else if (text.startsWith("@@ ")) line = Number(/\+(\d+)/.exec(text)[1]);
  else if (text.startsWith("+")) {
    const at = `${path}:${line}: ${text.slice(1).trim().slice(0, 140)}`;
    line += 1;
    if (inGoneFolder(path) || removed.has(path)) continue;
    for (const [, specifier] of text.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*|mock\(\s*)"([^"]+)"/g,
    )) {
      const target = targetOf(path, specifier);
      if (target !== undefined && missing.has(bare(target))) imports.push(at);
    }
    if (/@clerk\/|\bCLERK_|T3CODE_RELAY|relay[\w.-]*\.t3\.codes/.test(text)) services.push(at);
    else if (/clerk|relay|t3[ -]?connect|cloudflared|cloud-?link|connect-?auth/i.test(text))
      mentions.set(path, [...(mentions.get(path) ?? []), at]);
  }
}

const print = (title, lines) => {
  process.stdout.write(`== ${title}: ${lines.length}\n`);
  for (const entry of lines) process.stdout.write(`${entry}\n`);
};
print("MUST go: files the fork removed, or in folders it emptied", back);
print("READ: new files in folders the fork mostly emptied", arrivals);
print("MUST go: new imports of modules the fork removed", imports);
print("MUST go: new use of Clerk or T3's relay", services);
print(
  "READ: other new lines about them, per file (relaying between threads is a different thing)",
  [...mentions]
    .toSorted((left, right) => right[1].length - left[1].length)
    .map(([file, lines]) => `${String(lines.length).padStart(4)}  ${file}`),
);
process.exit(back.length + imports.length + services.length > 0 ? 1 : 0);
