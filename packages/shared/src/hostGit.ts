// oxlint-disable effecttsgo/node-builtin-import -- one plain check shared by Effect services and the VM git route's Node code; the symlink walk needs lstat and readlink
/**
 * What F10 Code's own Git may use on this computer. A VM thread can push any file into the
 * project folder, so nothing Git starts here may come from a work tree: no hook runs, and a
 * repository whose Git config uses a file or a command from its work tree is refused.
 */
import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { HostGitRefusal } from "@t3tools/contracts";

import {
  argumentsProblem,
  type CommandContext,
  commandProblem,
  isShim,
  programProblem,
} from "./hostGitCommand.ts";
import { hostGitRefusalEnglish } from "./hostGitRefusal.ts";

// Git 2.55 and later turn off an event's configured hooks (`hook.<name>.command`) with
// `hook.<event>.enabled`; `core.hooksPath` covers only hook files.
const HOOK_EVENTS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "post-index-change",
];

type ConfigEntries = ReadonlyArray<readonly [key: string, value: string]>;

/** Git config that turns off every hook, except the events a caller serves with its own. */
const noHooksGitConfig = (
  configuredHooks: ReadonlyArray<string>,
  ownEvents: ReadonlyArray<string> = [],
): ConfigEntries => [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ...HOOK_EVENTS.filter((event) => !ownEvents.includes(event)).map(
    (event) => [`hook.${event}.enabled`, "false"] as const,
  ),
  // Git 2.54 has configured hooks but not the switch above.
  ...configuredHooks.map((name) => [`hook.${name}.enabled`, "false"] as const),
];

/**
 * What every child of F10 Code gets, so that a Git it starts runs no hooks. Drops the config of a
 * `git -c` the server was started below, which would beat these entries.
 */
export const hooksOffEnv = (
  env: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform,
): Record<string, string | undefined> => ({
  ...gitConfigEntriesEnv(env, noHooksGitConfig([]), platform),
  GIT_CONFIG_PARAMETERS: undefined,
});

/** What Git, and a tool that starts it, gets on top of its environment. */
export const hostGitEnv = (
  env: Readonly<Record<string, unknown>>,
  inspection: HostGitInspection,
  platform: NodeJS.Platform,
): Record<string, string | undefined> => ({
  ...gitConfigEntriesEnv(env, hostGitConfig(inspection), platform),
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_EXTERNAL_DIFF: undefined,
  // Keeps a filter written in Python from loading its modules out of the project folder. Not for
  // every child: a project's own `python main.py` needs the files beside it.
  PYTHONSAFEPATH: "1",
  ...inspection.environment,
});

/** Git config with the hooks off, except a caller's own, and the blocked commands replaced. */
export const hostGitConfig = (
  { configuredHooks, blocked }: HostGitInspection,
  ownEvents: ReadonlyArray<string> = [],
): ConfigEntries => [
  ...noHooksGitConfig(configuredHooks, ownEvents),
  ...blocked.map(({ key, refusal }) => [key, stubCommand(key, refusal)] as const),
  // A stopped merge would leave the edits of a pull in the stash, which looks like losing them.
  ...(blocksMerges(blocked)
    ? ([
        ["merge.autoStash", "false"],
        ["rebase.autoStash", "false"],
      ] as const)
    : []),
];

/** Whether Git can't merge files here that name a merge driver. */
export const blocksMerges = (blocked: HostGitInspection["blocked"]) =>
  blocked.some(({ key }) => key.startsWith("merge."));

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

const stubs = new Map<string, HostGitRefusal>();

/** Says why it doesn't run, and fails with the status that makes Git stop instead of go on. */
const stubCommand = (key: string, refusal: HostGitRefusal) => {
  const text = hostGitRefusalEnglish(refusal).replace(/\p{Cc}+/gu, " ");
  stubs.set(text, refusal);
  // Git fills in `%` in a merge driver, and puts the files after a diff command.
  const printed = key.startsWith("merge.") ? text.replaceAll("%", "%%") : text;
  return `printf '%${key.startsWith("merge.") ? "%" : ""}s\\n' ${shellQuote(printed)} >&2; exit 129; :`;
};

/** The reason a Git command failed, when that was a command from its config being blocked. */
export const blockedGitCommand = (stderr: string): HostGitRefusal | undefined => {
  for (const [text, refusal] of stubs) if (stderr.includes(text)) return refusal;
  return undefined;
};

/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the last spelling of the count so command overrides win,
 * then update every spelling because Node may keep any one.
 * Leave invalid counts untouched so Git reports them.
 */
export const gitConfigEntriesEnv = (
  env: Readonly<Record<string, unknown>>,
  entries: ConfigEntries,
  platform: NodeJS.Platform,
): Record<string, string> => {
  const countKeys = Object.keys(env).filter((name) =>
    platform === "win32" ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT",
  );
  const countKey = countKeys.at(-1) ?? "GIT_CONFIG_COUNT";
  const inherited = env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    (typeof inherited !== "string" ||
      /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited)
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  const added: Record<string, string> = {};
  for (const name of [...countKeys, countKey]) added[name] = String(count + entries.length);
  entries.forEach(([key, value], index) => {
    added[`GIT_CONFIG_KEY_${count + index}`] = key;
    added[`GIT_CONFIG_VALUE_${count + index}`] = value;
  });
  return added;
};

interface ConfigEntry {
  readonly key: string;
  readonly value: string | null;
}

/** Git's config file grammar (config.c). `complete` is false where Git would stop with an error. */
export const parseGitConfig = (
  text: string,
): { readonly entries: ReadonlyArray<ConfigEntry>; readonly complete: boolean } => {
  const source = text.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
  const entries: Array<ConfigEntry> = [];
  const stopped = { entries, complete: false };
  let section = "";
  let at = 0;
  const skipLine = () => {
    const end = source.indexOf("\n", at);
    at = end === -1 ? source.length : end + 1;
  };
  while (at < source.length) {
    const char = source[at]!;
    if (/\s/u.test(char)) {
      at++;
    } else if (char === "#" || char === ";") {
      skipLine();
    } else if (char === "[") {
      const header = /\[([A-Za-z0-9.-]+)(?:[ \t]+"((?:\\[^\n]|[^"\\\n])*)")?\]/uy;
      header.lastIndex = at;
      const match = header.exec(source);
      if (match === null) return stopped;
      section = match[1]!.toLowerCase();
      if (match[2] !== undefined) section += `.${match[2].replace(/\\(.)/gu, "$1")}`;
      at = header.lastIndex;
    } else {
      const name = /([A-Za-z][A-Za-z0-9-]*)[ \t]*/uy;
      name.lastIndex = at;
      const match = name.exec(source);
      if (match === null || section === "") return stopped;
      at = name.lastIndex;
      const key = `${section}.${match[1]!.toLowerCase()}`;
      if (at >= source.length || source[at] === "\n") {
        entries.push({ key, value: null });
        continue;
      }
      if (source[at] !== "=") return stopped;
      at++;
      let value = "";
      let spaces = "";
      let quoted = false;
      for (; ; at++) {
        const next = source[at];
        if (next === undefined || next === "\n") {
          if (quoted) return stopped;
          break;
        }
        if (!quoted && (next === "#" || next === ";")) {
          skipLine();
          break;
        }
        if (!quoted && /\s/u.test(next)) {
          if (value !== "") spaces += next;
          continue;
        }
        value += spaces;
        spaces = "";
        if (next === '"') {
          quoted = !quoted;
        } else if (next === "\\") {
          at++;
          const escaped = source[at];
          if (escaped === "\n") continue;
          const plain = { t: "\t", b: "\b", n: "\n", "\\": "\\", '"': '"' }[escaped ?? ""];
          if (plain === undefined) return stopped;
          value += plain;
        } else {
          value += next;
        }
      }
      entries.push({ key, value });
    }
  }
  return { entries, complete: true };
};

// Every setting whose value Git, or Git LFS, starts as a program in a command F10 Code runs.
// Not aliases, editors and pagers: it uses none.
const SHELL_COMMAND =
  /^(?:filter\..*\.(?:clean|smudge|process)|diff\.external|diff\..*\.(?:command|textconv)|merge\..*\.driver|gpg\.ssh\.defaultkeycommand|core\.(?:sshcommand|alternaterefscommand)|uploadpack\.packobjectshook|remote\..*\.(?:uploadpack|receivepack)|lfs\.extension\..*\.(?:clean|smudge))$/su;
const CREDENTIAL_HELPER = /^credential\.(?:.*\.)?helper$/su;
// Started without a shell: the value is only the program.
const PROGRAM =
  /^(?:gpg\.(?:.*\.)?program|core\.(?:gitproxy|askpass)|lfs\.customtransfer\..*\.path)$/su;
const TRANSFER_ARGS = /^lfs\.customtransfer\..*\.args$/su;
const REMOTE_URL = /^remote\..*\.(?:push)?url$/su;
// `url.<base>.insteadOf` puts the base in front of an address.
const REWRITTEN_URL = /^url\.(ext::.*)\.(?:push)?insteadof$/su;
// Git can do most without these, so a refused one is replaced instead of ruling Git out.
const REPLACEABLE = /^(?:merge\..*\.driver|diff\.external|diff\..*\.(?:command|textconv))$/su;
const INCLUDE = /^include(?:if\..*)?\.path$/su;
const HOOK = /^hook\.(.+)\.(?:command|event)$/su;
const REMOTE_HELPER = /^remote\..*\.vcs$/su;
const isChecked = (key: string) =>
  [
    SHELL_COMMAND,
    CREDENTIAL_HELPER,
    PROGRAM,
    TRANSFER_ARGS,
    REMOTE_URL,
    REWRITTEN_URL,
    INCLUDE,
    HOOK,
    REMOTE_HELPER,
  ].some((pattern) => pattern.test(key));

// Commands Git takes from its environment: for a shell, and a program alone.
const COMMAND_VARIABLES = ["GIT_SSH_COMMAND"];
const PROGRAM_VARIABLES = ["GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PROXY_COMMAND"];
// Lists of folders that programs load code from. An empty entry in them is the current folder.
const FOLDER_LISTS = ["PATH", "PYTHONPATH", "PERL5LIB", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"];
const GIT_PROGRAM = /^(?:git|git-.*|ssh|gpg2?|gh|glab|jj|az)(?:\.(?:exe|cmd|bat))?$/iu;
const READ_VARIABLES = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_EXEC_PATH",
  "PATHEXT",
  ...FOLDER_LISTS,
  ...COMMAND_VARIABLES,
  ...PROGRAM_VARIABLES,
];

export interface HostGitInspection {
  /** Names of the hooks the config defines (`hook.<name>.command`), in files with untrue conditions too. */
  readonly configuredHooks: ReadonlyArray<string>;
  /** Why Git must not start here; `hostGitRefusalText` says it to the user. */
  readonly refusal: HostGitRefusal | undefined;
  /** Merge drivers and diff commands Git must not start; the rest of Git works without them. */
  readonly blocked: ReadonlyArray<{ readonly key: string; readonly refusal: HostGitRefusal }>;
  /** Changes to Git's environment, such as `PATH` without project folders. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** What the check left out, for the log. */
  readonly warnings: ReadonlyArray<string>;
}

const SYSTEM_PATH = "/usr/bin:/bin";

/** For a folder whose Git config wasn't read to its end. */
export const refusedInspection = (refusal: HostGitRefusal): HostGitInspection => ({
  configuredHooks: [],
  refusal,
  blocked: [],
  // The folders on `PATH` weren't looked at.
  environment: { PATH: SYSTEM_PATH },
  warnings: [],
});

export interface HostGitLocation {
  readonly cwd: string;
  /** Git's own environment: `HOME`, `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL` and `GIT_DIR` count. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** `--git-dir`, which wins over the environment. */
  readonly gitDir?: string | undefined;
}

const projectFolders = new Set<string>();

/**
 * Tells the check about a project of this process. A program in any project's repository counts as
 * a project file, since a VM thread of that project can change it.
 */
export const addHostGitProject = (folder: string) => void projectFolders.add(folder);

const readText = (file: string) =>
  NodeFSP.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "ELOOP"].includes(error.code ?? "")) {
      return undefined;
    }
    throw error;
  });

const lstatOrNull = (path: string) => NodeFSP.lstat(path).catch(() => null);

const stampOfStats = (stat: NodeFS.BigIntStats | null) =>
  stat === null ? "-" : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

// Links, sizes and times together tell whether a file must be read again.
const stampOf = async (path: string) => {
  const link = await NodeFSP.lstat(path, { bigint: true }).catch(() => null);
  if (!link?.isSymbolicLink()) return stampOfStats(link);
  const file = await NodeFSP.stat(path, { bigint: true }).catch(() => null);
  return `${stampOfStats(link)}/${stampOfStats(file)}`;
};

interface Repository {
  readonly gitDir: string;
  readonly commonDir: string;
  /** The work tree Git found, by its `.git`. */
  readonly top: string | undefined;
}

const realPath = (path: string) => NodeFSP.realpath(path).catch(() => NodePath.resolve(path));

/** Where a `.git` file, as linked worktrees and submodules have, says the Git directory is. */
const gitFileTarget = async (file: string) => {
  const target = /^gitdir: (.*?)[\r\n]*$/su.exec((await readText(file)) ?? "")?.[1];
  return target ? NodePath.resolve(NodePath.dirname(file), target) : undefined;
};

const repositoryAt = async (gitDir: string, top: string | undefined): Promise<Repository> => {
  const common = (await readText(NodePath.join(gitDir, "commondir")))?.trim();
  return {
    gitDir,
    commonDir: common ? NodePath.resolve(gitDir, common) : gitDir,
    top,
  };
};

/**
 * Git's own search: the nearest folder with a `.git`, or that is a Git directory itself. From the
 * real folder, as Git does: a link into a repository would otherwise lead past it.
 */
const findRepository = async (location: HostGitLocation): Promise<Repository | undefined> => {
  const cwd = await realPath(location.cwd);
  const named = location.gitDir ?? location.env.GIT_DIR;
  if (named) {
    const gitDir = await realPath(NodePath.isAbsolute(named) ? named : `${cwd}/${named}`);
    // Git takes the folder it runs in for the work tree. One that holds the user's home folder, such
    // as `/`, isn't: every file would count as the project's, `/dev/null` and Git itself too.
    const top = isInside(await realPath(homeOf(location)), cwd) ? undefined : cwd;
    return repositoryAt((await gitFileTarget(gitDir)) ?? gitDir, top);
  }
  for (let directory = cwd; ;) {
    const dotGit = NodePath.join(directory, ".git");
    const info = await NodeFSP.stat(dotGit).catch(() => null);
    if (info?.isDirectory()) return repositoryAt(dotGit, directory);
    if (info?.isFile()) {
      const target = await gitFileTarget(dotGit);
      if (target !== undefined) return repositoryAt(target, directory);
    }
    if (
      (await lstatOrNull(NodePath.join(directory, "HEAD"))) !== null &&
      (await lstatOrNull(NodePath.join(directory, "objects"))) !== null
    ) {
      return repositoryAt(directory, undefined);
    }
    const parent = NodePath.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
};

const findRepositoryFrom = (cwd: string, platform: NodeJS.Platform) =>
  findRepository({ cwd, env: {}, platform });

const isOpenProject = async (repository: Repository, platform: NodeJS.Platform) => {
  const commonDir = await realPath(repository.commonDir);
  for (const folder of projectFolders) {
    const project = await findRepositoryFrom(folder, platform);
    if (project !== undefined && (await realPath(project.commonDir)) === commonDir) return true;
  }
  return false;
};

/**
 * The repositories around a folder. One that holds the user's home folder, as some keep their
 * dotfiles, counts only when it is a project: its files would be all of the user's own.
 */
const enclosingRepositories = async (folder: string, location: HostGitLocation) => {
  const found: Array<Repository & { readonly top: string }> = [];
  const home = await realPath(homeOf(location));
  for (let from = NodePath.dirname(folder); ;) {
    const outer = await findRepositoryFrom(from, location.platform);
    if (outer === undefined) return found;
    const { top } = outer;
    if (
      top !== undefined &&
      (!isInside(home, top) || (await isOpenProject(outer, location.platform)))
    ) {
      found.push({ ...outer, top });
    }
    from = NodePath.dirname(top ?? outer.gitDir);
    if (from === (top ?? outer.gitDir)) return found;
  }
};

/** Git refuses to check out anything below a `.git`, so no push puts a file there. */
const isInGitDir = (path: string) => /(?:^|[\\/])\.git[\\/]/iu.test(path);

/**
 * Whether a bare repository Git found is a folder of a project's files: anyone who pushes `HEAD`,
 * `objects` and `config` there would write the config of a Git started in that folder.
 */
const isFolderOfProject = async (location: HostGitLocation, bare: Repository) =>
  !isInGitDir(`${bare.gitDir}/`) &&
  (await enclosingRepositories(bare.gitDir, location)).some(({ gitDir, commonDir }) =>
    [gitDir, commonDir].every((dir) => !isInside(bare.gitDir, dir)),
  );

/** Windows ignores the case of a variable's name. */
const variableOf = ({ env, platform }: HostGitLocation, name: string) =>
  platform === "win32"
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === name)?.[1]
    : env[name];

/** The settings in `GIT_CONFIG_COUNT` and its keys and values that the check looks at. */
const environmentConfig = (location: HostGitLocation): ReadonlyArray<ConfigEntry> => {
  const count = Number.parseInt(variableOf(location, "GIT_CONFIG_COUNT") ?? "", 10) || 0;
  const entries: Array<ConfigEntry> = [];
  for (let index = 0; index < count; index++) {
    const name = variableOf(location, `GIT_CONFIG_KEY_${index}`);
    if (name === undefined) break;
    // Only the middle of a name keeps its case.
    const key = name.replace(/^[^.]*|[^.]*$/gu, (part) => part.toLowerCase());
    const value = variableOf(location, `GIT_CONFIG_VALUE_${index}`) ?? "";
    if (value !== "" && isChecked(key)) entries.push({ key, value });
  }
  return entries;
};

const systemFiles = new Map<string, Promise<ReadonlyArray<string>>>();

/** The system-wide config file, whose place is built into Git. */
const systemConfigFiles = async (location: HostGitLocation, path: string | undefined) => {
  if (/^(?:true|yes|on|[1-9]\d*)$/iu.test(variableOf(location, "GIT_CONFIG_NOSYSTEM") ?? "")) {
    return [];
  }
  const named = variableOf(location, "GIT_CONFIG_SYSTEM");
  if (named !== undefined) return named === "" ? [] : [NodePath.resolve(location.cwd, named)];
  const key = path ?? "";
  let files = systemFiles.get(key);
  if (files === undefined) {
    files = new Promise((resolve) => {
      NodeChildProcess.execFile(
        "git",
        ["var", "GIT_CONFIG_SYSTEM"],
        {
          cwd: NodePath.parse(NodePath.resolve(location.cwd)).root,
          env: {
            ...process.env,
            GIT_DIR: undefined,
            PATH: path,
            ...(location.platform === "win32" ? { Path: path } : {}),
          },
          timeout: 5_000,
          windowsHide: true,
        },
        (error, stdout) => {
          const lines = error === null ? stdout.split(/\r?\n/u).filter(NodePath.isAbsolute) : [];
          // Git before 2.42 doesn't say.
          resolve(lines.length > 0 ? lines : ["/etc/gitconfig"]);
        },
      );
    });
    systemFiles.set(key, files);
  }
  return files;
};

const homeOf = ({ env }: HostGitLocation) => env.HOME ?? env.USERPROFILE ?? NodeOS.homedir();

const isInside = (path: string, root: string) => {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

const inspect = async (
  location: HostGitLocation,
  repository: Repository | undefined,
  /** Notes a path whose change makes the answer stale; `rarely` for one looked at now and then. */
  read: (path: string, rarely?: boolean) => Promise<void>,
): Promise<HostGitInspection> => {
  const home = homeOf(location);
  const ignoresCase = location.platform === "win32" || location.platform === "darwin";
  const comparable = (path: string) => (ignoresCase ? path.toLowerCase() : path);
  const isWithin = (path: string, root: string) => isInside(comparable(path), comparable(root));

  const roots: Array<string> = [];
  const gitDirs: Array<string> = [];
  const addReal = async (list: Array<string>, path: string) => {
    list.push(path);
    const real = await NodeFSP.realpath(path).catch(() => path);
    if (real !== path) list.push(real);
  };
  const ownCommonDirs = new Set<string>();
  const addRepository = async ({ gitDir, commonDir, top }: Repository) => {
    ownCommonDirs.add(await realPath(commonDir));
    await addReal(gitDirs, gitDir);
    await addReal(gitDirs, commonDir);
    if (top !== undefined) await addReal(roots, top);
    if (NodePath.basename(commonDir) === ".git") await addReal(roots, NodePath.dirname(commonDir));
  };
  if (repository !== undefined) {
    await addRepository(repository);
    const configured = parseGitConfig(
      (await readText(NodePath.join(repository.commonDir, "config"))) ?? "",
    ).entries.findLast(({ key }) => key === "core.worktree")?.value;
    if (configured) await addReal(roots, NodePath.resolve(repository.gitDir, configured));
    for (const outer of await enclosingRepositories(
      repository.top ?? repository.gitDir,
      location,
    )) {
      await addRepository(outer);
    }
  }

  type Owner = "own" | "another" | undefined;
  const owners = new Map<string, Promise<Owner>>();
  /** Whose work tree a folder is in: this project's, linked worktrees too, or another project's. */
  const ownerOf = (folder: string): Promise<Owner> => {
    let owner = owners.get(folder);
    if (owner === undefined) {
      owner = (async () => {
        const parent = NodePath.dirname(folder);
        const outer = parent === folder ? undefined : await ownerOf(parent);
        if (outer === "own") return outer;
        const dotGit = NodePath.join(folder, ".git");
        if ((await lstatOrNull(dotGit)) === null) {
          // `git worktree add` and `move` can make it one later.
          await read(dotGit);
          return outer;
        }
        const found = await findRepositoryFrom(folder, location.platform);
        if (found?.top === undefined) return outer;
        if (ownCommonDirs.has(await realPath(found.commonDir))) return "own";
        return (await isOpenProject(found, location.platform)) ? "another" : outer;
      })();
      owners.set(folder, owner);
    }
    return owner;
  };
  const isIn = async (path: string, anyProject: boolean) => {
    if (gitDirs.some((dir) => isWithin(path, dir))) return false;
    if (roots.some((root) => isWithin(path, root))) return true;
    if (isInGitDir(path)) return false;
    const owner = await ownerOf(NodePath.dirname(path));
    return owner === "own" || (anyProject && owner === "another");
  };
  /** Whether opening `path` goes through a work tree at any step: a link in one can be replaced. */
  const comesFromWorkTree = async (path: string, anyProject = false): Promise<boolean> => {
    let left = NodePath.resolve(path);
    let done = NodePath.parse(left).root;
    let rest = left.slice(done.length).split(NodePath.sep).filter(Boolean);
    if (await isIn(left, anyProject)) return true;
    for (let links = 0; rest.length > 0;) {
      const next = NodePath.join(done, rest[0]!);
      const info = await lstatOrNull(next);
      if (info === null) return false;
      if (!info.isSymbolicLink()) {
        done = next;
        rest = rest.slice(1);
        continue;
      }
      // Git gives up on such a loop too.
      if (++links > 40) return false;
      await read(next);
      left = NodePath.resolve(done, await NodeFSP.readlink(next), ...rest.slice(1));
      if ((await isIn(next, anyProject)) || (await isIn(left, anyProject))) return true;
      done = NodePath.parse(left).root;
      rest = left.slice(done.length).split(NodePath.sep).filter(Boolean);
    }
    return false;
  };

  const configuredHooks = new Set<string>();
  const expandHome = (path: string) => {
    const user = /^~([^\\/]*)(?=[\\/]|$)/u.exec(path);
    if (user === null) return path;
    return user[1] === "" || user[1] === NodePath.basename(home)
      ? NodePath.join(home, path.slice(user[0].length))
      : undefined;
  };
  const base = repository?.top ?? location.cwd;
  const isProjectPath = (path: string) => comesFromWorkTree(NodePath.resolve(base, path), true);
  const isWindows = location.platform === "win32";
  const separator = isWindows ? ";" : ":";
  const environment: Record<string, string | undefined> = {};
  const setVariable = (name: string, value: string | undefined) => {
    const spellings = isWindows
      ? Object.keys(location.env).filter((key) => key.toUpperCase() === name)
      : [name];
    for (const spelling of spellings) environment[spelling] = value;
  };
  const programFiles: Pick<CommandContext, "realName" | "startOf"> = {
    realName: async (file) => NodePath.basename(await realPath(file)),
    startOf: async (file) => {
      const handle = await NodeFSP.open(file).catch(() => undefined);
      if (handle === undefined) return "";
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
        return buffer.toString("latin1", 0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
  /** Whether mise or asdf stands in for Git, or for what Git starts, in a folder. */
  const hasShims = async (folder: string) => {
    // A push can't write there, so a look now and then is enough.
    await read(folder, true);
    const names = (await NodeFSP.readdir(folder).catch(() => [])).filter(
      (name) => NodePath.basename(folder) === "shims" || GIT_PROGRAM.test(name),
    );
    for (const name of names) {
      const shim = { platform: location.platform, ...programFiles };
      if (await isShim(NodePath.join(folder, name), shim)) return true;
    }
    return false;
  };
  let path: string | undefined;
  const shimFolders: Array<string> = [];
  for (const name of FOLDER_LISTS) {
    const list = variableOf(location, name);
    if (list === undefined) continue;
    const entries = list.split(separator);
    const kept: Array<string> = [];
    for (const entry of entries) {
      const folder = isWindows ? entry.replaceAll('"', "") : entry;
      if (!NodePath.isAbsolute(folder) || (await isProjectPath(NodePath.join(folder, "x"))))
        continue;
      if (name === "PATH" && (await hasShims(folder))) shimFolders.push(entry);
      else kept.push(entry);
    }
    // Without a `PATH`, programs look in the current folder on some systems.
    const value = kept.join(separator) || (name === "PATH" && !isWindows ? SYSTEM_PATH : "");
    if (kept.length < entries.length) setVariable(name, value || undefined);
    if (name === "PATH") path = value;
  }
  const execPath = variableOf(location, "GIT_EXEC_PATH");
  if (
    execPath &&
    (!NodePath.isAbsolute(execPath) || (await isProjectPath(NodePath.join(execPath, "x"))))
  ) {
    setVariable("GIT_EXEC_PATH", undefined);
  }
  const findOnPath = async (name: string) => {
    const extensions = isWindows
      ? ["", ...(variableOf(location, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";")]
      : [""];
    // Git won't find those in the last folders, but the reason to give is that they are shims.
    for (const entry of [...(path ?? "").split(separator).filter(Boolean), ...shimFolders]) {
      for (const extension of extensions) {
        const file = NodePath.join(entry.replaceAll('"', ""), name + extension);
        const info = await NodeFSP.stat(file).catch(() => null);
        if (info?.isFile() && (isWindows || (info.mode & 0o111) !== 0)) {
          await read(file);
          return file;
        }
      }
    }
    return undefined;
  };
  const context: CommandContext = {
    platform: location.platform,
    home,
    quotedPlaceholders: "",
    appendsPath: false,
    isProjectPath,
    findOnPath,
    ...programFiles,
    isAbsolute: NodePath.isAbsolute,
  };
  /** Why the command in a setting must not start; undefined for any other setting too. */
  const settingProblem = async (key: string, value: string) => {
    if (value.trim() === "") return undefined;
    if (CREDENTIAL_HELPER.test(key)) {
      // `store` names a program of Git's; `!` and an absolute path are commands.
      const command = value.startsWith("!")
        ? value.slice(1)
        : NodePath.isAbsolute(value)
          ? value
          : `git-credential-${value}`;
      return commandProblem(command, context);
    }
    if (PROGRAM.test(key)) {
      const program = key === "core.gitproxy" ? value.replace(/ for \S+$/u, "") : value;
      return program === "none"
        ? undefined
        : programProblem(expandHome(program) ?? program, context);
    }
    if (TRANSFER_ARGS.test(key)) return argumentsProblem(value, context);
    const address = REMOTE_URL.test(key) ? value : (REWRITTEN_URL.exec(key)?.[1] ?? "");
    if (address.startsWith("ext::")) return commandProblem(address.slice("ext::".length), context);
    if (!SHELL_COMMAND.test(key)) return undefined;
    return commandProblem(value, {
      ...context,
      quotedPlaceholders: key.startsWith("filter.") ? "f" : key.startsWith("merge.") ? "PSXY" : "",
      appendsPath: key.startsWith("diff."),
    });
  };
  /** The command that sets nbstripout up without `python -m`. */
  const nbstripoutFix = async (file: string, key: string, value: string) => {
    const [, python = "", options = ""] =
      /^\s*"?([^"]*?)"?\s+(?:-I\s+)?-m\s+nbstripout(.*)$/su.exec(value) ?? [];
    const beside = NodePath.join(NodePath.dirname(python), "nbstripout");
    const installed =
      NodePath.isAbsolute(python) && (await NodeFSP.stat(beside).catch(() => null)) !== null;
    const command = `${installed ? `"${beside}"` : "nbstripout"}${options}`;
    return `git config --file ${shellQuote(file)} ${shellQuote(key)} ${shellQuote(command)}`;
  };

  const blocked = new Map<string, HostGitRefusal>();
  const warnings: Array<string> = [];
  /** Checks a setting from a file, or from the environment. */
  const checkSetting = async (
    { key, value }: ConfigEntry,
    file: string | undefined,
  ): Promise<HostGitRefusal | undefined> => {
    if (value === null) return undefined;
    const source = file ?? "The environment";
    if (INCLUDE.test(key)) {
      const target = expandHome(value);
      if (target === undefined) {
        warnings.push(`${source} includes ${value}, which wasn't checked.`);
        return undefined;
      }
      // Git takes no relative include from the environment.
      if (file === undefined && !NodePath.isAbsolute(target)) return undefined;
      const path = NodePath.resolve(NodePath.dirname(file ?? ""), target);
      return (await comesFromWorkTree(path))
        ? { reason: "includes-project-file", ...(file === undefined ? {} : { file }), path }
        : visit(path);
    }
    const hook = HOOK.exec(key)?.[1];
    if (hook !== undefined) configuredHooks.add(hook);
    if (REMOTE_HELPER.test(key)) {
      warnings.push(
        `${source} sets ${key}, so Git starts git-remote-${value}, which wasn't checked.`,
      );
    }
    const problem = await settingProblem(key, value);
    if (problem === undefined) return undefined;
    // The address in a setting's name can hold a password.
    const setting = key.replace(/:\/\/[^/@]*@/u, "://");
    const named = { ...(file === undefined ? {} : { file }), setting };
    if (REPLACEABLE.test(key)) {
      if (!blocked.has(key)) blocked.set(key, { reason: "command-blocked", ...named });
      return undefined;
    }
    if (problem !== "python-module") return { reason: `command-${problem}`, ...named };
    return file === undefined
      ? { reason: "command-runs-code", ...named }
      : { reason: "command-python-module", ...named, fix: await nbstripoutFix(file, key, value) };
  };

  const seen = new Set<string>();
  /** Reads a config file and what it includes, whether or not an `includeIf` condition holds now. */
  const visit = async (file: string, rarely = false): Promise<HostGitRefusal | undefined> => {
    if (seen.has(file)) return undefined;
    seen.add(file);
    await read(file, rarely);
    const text = await readText(file);
    if (text === undefined) return undefined;
    const { entries, complete } = parseGitConfig(text);
    for (const entry of entries) {
      const refusal = await checkSetting(entry, file);
      if (refusal !== undefined) return refusal;
    }
    return complete ? undefined : { reason: "config-unreadable", file };
  };

  /** Linked worktrees and submodules can have a second file of their own. */
  const visitGitDir = async (directory: string) =>
    (await visit(NodePath.join(directory, "config"), true)) ??
    visit(NodePath.join(directory, "config.worktree"), true);

  /**
   * Git reads these when a command in the project looks into its submodules. There can be hundreds,
   * and nothing a push changes is among them.
   */
  const visitSubmodules = async (folder: string): Promise<HostGitRefusal | undefined> => {
    await read(folder, true);
    const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch(() => []);
    const refusals = await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory()) return undefined;
        const directory = NodePath.join(folder, entry.name);
        return (await lstatOrNull(NodePath.join(directory, "HEAD"))) === null
          ? visitSubmodules(directory)
          : ((await visitGitDir(directory)) ??
              visitSubmodules(NodePath.join(directory, "modules")));
      }),
    );
    return refusals.find((refusal) => refusal !== undefined);
  };
  /** Submodules that were cloned in place keep their Git directory in the work tree. */
  const visitSubmodulesInPlace = async (top: string) => {
    const file = NodePath.join(top, ".gitmodules");
    await read(file);
    for (const { key, value } of parseGitConfig((await readText(file)) ?? "").entries) {
      if (!value || !/^submodule\..*\.path$/su.test(key)) continue;
      const directory = NodePath.resolve(top, value, ".git");
      const refusal = isInside(directory, top) ? await visitGitDir(directory) : undefined;
      if (refusal !== undefined) return refusal;
    }
    return undefined;
  };

  const globalFile = location.env.GIT_CONFIG_GLOBAL;
  const files = [...(await systemConfigFiles(location, path))];
  files.push(
    ...(globalFile === undefined
      ? [
          NodePath.join(
            location.env.XDG_CONFIG_HOME || NodePath.join(home, ".config"),
            "git",
            "config",
          ),
          NodePath.join(home, ".gitconfig"),
        ]
      : globalFile === ""
        ? []
        : [NodePath.resolve(location.cwd, globalFile)]),
  );
  if (repository !== undefined) {
    files.push(
      NodePath.join(repository.commonDir, "config"),
      NodePath.join(repository.gitDir, "config.worktree"),
    );
  }
  let refusal: HostGitRefusal | undefined;
  for (const name of [...COMMAND_VARIABLES, ...PROGRAM_VARIABLES]) {
    const value = variableOf(location, name);
    if (refusal !== undefined || !value?.trim()) continue;
    const problem = await (COMMAND_VARIABLES.includes(name) ? commandProblem : programProblem)(
      value,
      context,
    );
    if (problem === undefined) continue;
    refusal = {
      reason: problem === "python-module" ? "command-runs-code" : `command-${problem}`,
      setting: name,
    };
  }
  for (const entry of environmentConfig(location)) refusal ??= await checkSetting(entry, undefined);
  for (const file of refusal === undefined ? files : []) {
    refusal = (await comesFromWorkTree(file))
      ? { reason: "config-in-project", file }
      : await visit(file);
    if (refusal !== undefined) break;
  }
  if (repository !== undefined) {
    const { gitDir, commonDir, top } = repository;
    for (const directory of new Set([commonDir, gitDir])) {
      refusal ??= await visitSubmodules(NodePath.join(directory, "modules"));
    }
    if (top !== undefined) refusal ??= await visitSubmodulesInPlace(top);
  }
  return {
    configuredHooks: [...configuredHooks],
    refusal,
    blocked: Array.from(blocked, ([key, reason]) => ({ key, refusal: reason })),
    environment,
    warnings,
  };
};

interface Inspected {
  readonly stamps: ReadonlyMap<string, string>;
  readonly rareStamps: ReadonlyMap<string, string>;
  rarelyChecked: number;
  readonly result: HostGitInspection;
}

const MAX_CACHED = 512;
const RARE_CHECK_MS = 2_000;

const areCurrent = async (stamps: ReadonlyMap<string, string>) => {
  const same = await Promise.all(
    Array.from(stamps, async ([path, stamp]) => (await stampOf(path)) === stamp),
  );
  return same.every(Boolean);
};
const cached = new Map<string, Inspected>();
const running = new Map<string, Promise<HostGitInspection>>();

const inspectCached = async (
  location: HostGitLocation,
  key: string,
): Promise<HostGitInspection> => {
  const repository = await findRepository(location);
  if (
    repository !== undefined &&
    repository.top === undefined &&
    (await isFolderOfProject(location, repository))
  ) {
    return refusedInspection({ reason: "repository-in-project", path: repository.gitDir });
  }
  const cacheKey = `${key}\0${repository?.gitDir ?? ""}\0${repository?.commonDir ?? ""}\0${repository?.top ?? ""}`;
  const previous = cached.get(cacheKey);
  const now = performance.now();
  if (previous !== undefined && (await areCurrent(previous.stamps))) {
    if (now - previous.rarelyChecked < RARE_CHECK_MS) return previous.result;
    if (await areCurrent(previous.rareStamps)) {
      previous.rarelyChecked = now;
      return previous.result;
    }
  }
  // Stamped before the read, so a file that changes meanwhile is read again next time.
  const stamps = new Map<string, string>();
  const rareStamps = new Map<string, string>();
  const result = await inspect(location, repository, async (path, rarely = false) => {
    const list = rarely ? rareStamps : stamps;
    if (!list.has(path)) list.set(path, await stampOf(path));
  });
  cached.delete(cacheKey);
  if (cached.size >= MAX_CACHED) cached.delete(cached.keys().next().value!);
  cached.set(cacheKey, { stamps, rareStamps, rarelyChecked: now, result });
  return result;
};

/**
 * Reads the Git config that applies in a folder, without starting Git. Cheap enough to run before
 * every Git process: while no config file changed, it only stats them. Concurrent calls for a
 * folder share one check, so a folder on a hung mount holds one of libuv's threads, not all.
 */
export const inspectHostGit = (location: HostGitLocation): Promise<HostGitInspection> => {
  const key = JSON.stringify([
    location.cwd,
    location.gitDir,
    location.env.GIT_DIR,
    ...READ_VARIABLES.map((name) => variableOf(location, name)),
    environmentConfig(location),
    projectFolders.size,
  ]);
  const inFlight = running.get(key);
  if (inFlight !== undefined) return inFlight;
  const check = inspectCached(location, key).finally(() => running.delete(key));
  running.set(key, check);
  return check;
};

/** A folder on this computer that a remote's address names, as Git tells them apart; else undefined. */
const localAddress = (address: string, home: string) => {
  if (/^file:\/\//iu.test(address)) {
    const path = address.slice("file://".length);
    return /%[\da-f]{2}/iu.test(path) ? decodeURIComponent(path) : path;
  }
  const colon = address.indexOf(":");
  const slash = address.indexOf("/");
  if (colon !== -1 && !(slash !== -1 && slash < colon) && !NodePath.isAbsolute(address)) {
    return undefined;
  }
  return address.replace(/^~(?=\/|$)/u, () => home);
};

/**
 * Pushing to a repository on this computer starts Git there, which has its own hooks and config and
 * gets none of ours: Git clears them for it. Gives the `--receive-pack` that turns its hooks off, or
 * why its config rules a push out; nothing for remotes on servers.
 */
export const inspectLocalRemote = async (
  location: HostGitLocation,
  addresses: ReadonlyArray<string>,
): Promise<
  | { readonly receivePack?: string }
  | { readonly refusal: HostGitRefusal }
  | { readonly problem: string }
> => {
  const folders = addresses.map((address) => localAddress(address, homeOf(location)));
  if (folders.every((folder) => folder === undefined)) return {};
  const configuredHooks = new Set<string>();
  for (const folder of folders) {
    if (folder === undefined) {
      return {
        problem:
          "This remote pushes to a server and to a folder on this computer at once, and hooks can't be turned off for only one of them. Give the folder a remote of its own.",
      };
    }
    let repository: string | undefined;
    let isUnclear = folder.startsWith("~");
    for (const suffix of ["", ".git"]) {
      const candidate = `${NodePath.resolve(location.cwd, folder)}${suffix}`;
      for (const entry of [".git", "HEAD"]) {
        if ((await lstatOrNull(NodePath.join(candidate, entry))) !== null) repository ??= candidate;
      }
      // Git also follows a file that names the Git directory.
      const info = await NodeFSP.stat(candidate).catch(() => null);
      isUnclear ||= info?.isFile() === true;
    }
    if (repository === undefined) {
      if (!isUnclear) continue;
      return {
        problem: `F10 Code can't tell which Git repository ${folder} is. Give this remote the full path of the repository's folder.`,
      };
    }
    const inspection = await inspectHostGit({
      cwd: repository,
      env: { ...location.env, GIT_DIR: undefined },
      platform: location.platform,
    });
    if (inspection.refusal !== undefined) return { refusal: inspection.refusal };
    for (const name of inspection.configuredHooks) configuredHooks.add(name);
  }
  const settings = noHooksGitConfig([...configuredHooks]);
  return {
    receivePack: `git ${settings.map(([key, value]) => `-c ${shellQuote(`${key}=${value}`)}`).join(" ")} receive-pack`,
  };
};
