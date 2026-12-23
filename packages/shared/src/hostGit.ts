// oxlint-disable effecttsgo/node-builtin-import -- one plain check shared by Effect services and the VM git route's Node code; the symlink walk needs lstat and readlink
/**
 * What F10 Code's own Git may use on this computer. A VM thread can push any file into the
 * project folder, so nothing Git starts here may come from a work tree: no hook runs, and a
 * repository whose Git config uses a file or a command from its work tree is refused.
 */
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { HostGitRefusal } from "@t3tools/contracts";

import {
  argumentsProblem,
  type CommandContext,
  commandProblem,
  programProblem,
} from "./hostGitCommand.ts";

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
export const noHooksGitConfig = (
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
 * Keeps a filter written in Python from loading its modules out of the project folder. Only for
 * Git and tools around it: a project's own `python main.py` needs the files beside it.
 */
export const SAFE_PYTHON_ENV = { PYTHONSAFEPATH: "1" };

/**
 * What every child of F10 Code gets, so that a Git it starts runs no hooks. Drops the config of a
 * `git -c` the server was started below, which would beat these entries.
 */
export const hostGitEnv = (
  env: Readonly<Record<string, unknown>>,
  configuredHooks: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): Record<string, string | undefined> => ({
  ...gitConfigEntriesEnv(env, noHooksGitConfig(configuredHooks), platform),
  GIT_CONFIG_PARAMETERS: undefined,
});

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
  /^(?:filter\..*\.(?:clean|smudge|process)|diff\.external|diff\..*\.(?:command|textconv)|merge\..*\.driver|gpg\.ssh\.defaultkeycommand|core\.(?:sshcommand|alternaterefscommand)|remote\..*\.(?:uploadpack|receivepack)|lfs\.extension\..*\.(?:clean|smudge))$/su;
const CREDENTIAL_HELPER = /^credential\.(?:.*\.)?helper$/su;
// Started without a shell: the value is only the program.
const PROGRAM =
  /^(?:gpg\.(?:.*\.)?program|core\.(?:gitproxy|askpass)|lfs\.customtransfer\..*\.path)$/su;
const TRANSFER_ARGS = /^lfs\.customtransfer\..*\.args$/su;
const REMOTE_URL = /^remote\..*\.(?:push)?url$/su;
// `url.<base>.insteadOf` puts the base in front of an address.
const REWRITTEN_URL = /^url\.(ext::.*)\.(?:push)?insteadof$/su;

export interface HostGitInspection {
  /** Names of the hooks the config defines (`hook.<name>.command`), in files with untrue conditions too. */
  readonly configuredHooks: ReadonlyArray<string>;
  /** Why Git must not start here; `hostGitRefusalText` says it to the user. */
  readonly refusal: HostGitRefusal | undefined;
}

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
    return repositoryAt((await gitFileTarget(gitDir)) ?? gitDir, cwd);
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

/**
 * Whether a bare repository Git found is a folder of a project's files: anyone who pushes `HEAD`,
 * `objects` and `config` there would write the config of a Git started in that folder.
 */
const isFolderOfProject = async (location: HostGitLocation, bare: Repository) =>
  (await enclosingRepositories(bare.gitDir, location)).some(({ gitDir, commonDir }) =>
    [gitDir, commonDir].every((dir) => !isInside(bare.gitDir, dir)),
  );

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
  const isInGitDir = (path: string) => /(?:^|[\\/])\.git[\\/]/iu.test(path);
  const isIn = async (path: string, anyProject: boolean) => {
    if (gitDirs.some((dir) => isWithin(path, dir))) return false;
    if (roots.some((root) => isWithin(path, root))) return true;
    // Git refuses to check out anything below a `.git`.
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
  const variable = (name: string) =>
    isWindows
      ? Object.entries(location.env).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : location.env[name];
  const findOnPath = async (name: string) => {
    const extensions = isWindows
      ? ["", ...(variable("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";")]
      : [""];
    for (const entry of (variable("PATH") ?? "").split(isWindows ? ";" : ":")) {
      const folder = NodePath.resolve(base, entry);
      // A push can put a program into such a folder later, ahead of the one found now.
      const watched = await isProjectPath(NodePath.join(folder, name));
      for (const extension of extensions) {
        const file = NodePath.join(folder, name + extension);
        if (watched) await read(file);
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
    realName: async (path) => NodePath.basename(await realPath(path)),
    isAbsolute: NodePath.isAbsolute,
    pythonPathIsSafe: async () => {
      const entries = variable("PYTHONPATH");
      if (!entries) return true;
      for (const entry of entries.split(isWindows ? ";" : ":")) {
        if (!NodePath.isAbsolute(entry) || (await isProjectPath(NodePath.join(entry, "x")))) {
          return false;
        }
      }
      return true;
    },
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
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const command = `${installed ? `"${beside}"` : "nbstripout"}${options}`;
    return `git config --file ${quote(file)} ${quote(key)} ${quote(command)}`;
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
    for (const { key, value } of entries) {
      if (value === null) continue;
      if (/^include(?:if\..*)?\.path$/su.test(key)) {
        const target = expandHome(value);
        if (target === undefined) continue;
        const path = NodePath.resolve(NodePath.dirname(file), target);
        if (await comesFromWorkTree(path)) {
          return { reason: "includes-project-file", file, path };
        }
        const refusal = await visit(path);
        if (refusal !== undefined) return refusal;
        continue;
      }
      const hook = /^hook\.(.+)\.(?:command|event)$/su.exec(key)?.[1];
      if (hook !== undefined) configuredHooks.add(hook);
      const problem = await settingProblem(key, value);
      if (problem === undefined) continue;
      return {
        reason: `command-${problem}`,
        file,
        // The address in a setting's name can hold a password.
        setting: key.replace(/:\/\/[^/@]*@/u, "://"),
        ...(problem === "python-module" ? { fix: await nbstripoutFix(file, key, value) } : {}),
      };
    }
    return complete ? undefined : { reason: "config-unreadable", file };
  };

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
          : ((await visit(NodePath.join(directory, "config"), true)) ??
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
      const config = NodePath.resolve(top, value, ".git", "config");
      const refusal = isInside(config, top) ? await visit(config, true) : undefined;
      if (refusal !== undefined) return refusal;
    }
    return undefined;
  };

  const globalFile = location.env.GIT_CONFIG_GLOBAL;
  const files =
    globalFile === undefined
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
        : [NodePath.resolve(location.cwd, globalFile)];
  if (repository !== undefined) {
    files.push(
      NodePath.join(repository.commonDir, "config"),
      NodePath.join(repository.gitDir, "config.worktree"),
    );
  }
  let refusal: HostGitRefusal | undefined;
  for (const file of files) {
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
  return { configuredHooks: [...configuredHooks], refusal };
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
    return {
      configuredHooks: [],
      refusal: { reason: "repository-in-project", path: repository.gitDir },
    };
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
  const { env } = location;
  const key = [
    location.cwd,
    location.gitDir,
    env.GIT_DIR,
    env.HOME,
    env.XDG_CONFIG_HOME,
    env.GIT_CONFIG_GLOBAL,
    env.PATH ?? env.Path,
    env.PYTHONPATH,
    projectFolders.size,
  ].join("\0");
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
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const settings = noHooksGitConfig([...configuredHooks]);
  return {
    receivePack: `git ${settings.map(([key, value]) => `-c ${quote(`${key}=${value}`)}`).join(" ")} receive-pack`,
  };
};
