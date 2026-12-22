// oxlint-disable effecttsgo/node-builtin-import -- one plain check shared by Effect services and the VM git route's Node code; the symlink walk needs lstat and readlink
/**
 * What F10 Code's own Git may use on this computer. A VM thread can push any file into the
 * project folder, so nothing Git starts here may come from a work tree: no hook runs, and a
 * repository whose Git config uses a file or a command from its work tree is refused.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
const COMMAND_KEYS =
  /^(?:filter\..*\.(?:clean|smudge|process)|diff\.external|diff\..*\.(?:command|textconv)|merge\..*\.driver|credential\.(?:.*\.)?helper|gpg\.(?:.*\.)?program|gpg\.ssh\.defaultkeycommand|core\.(?:sshcommand|gitproxy|askpass|alternaterefscommand)|remote\..*\.(?:uploadpack|receivepack)|lfs\.customtransfer\..*\.path|lfs\.extension\..*\.(?:clean|smudge))$/su;

const SHELLS = /^(?:ba|da|z|k|fi)?sh(?:\.exe)?$/iu;
const INTERPRETERS =
  /^(?:env|(?:ba|da|z|k|fi)?sh|node|nodejs|bun|deno|tsx|python[\d.]*|ruby|perl|php|pwsh|powershell)(?:\.exe)?$/iu;
const COMMAND_PREFIXES = /^(?:exec|command|nohup|time|!|\{)$/u;
const FROM_WORK_TREE = /--show-toplevel|--show-cdup|\$\{?(?:PWD|GIT_DIR|GIT_WORK_TREE)\b/u;

/** The files a shell command would start: its programs, and the scripts interpreters are given. */
const startedFiles = (command: string): ReadonlyArray<string> => {
  const files: Array<string> = [];
  const words = command.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\;|&()`])+|[;|&()`\n]/gu);
  let atStart = true;
  // What runs the next argument that is no option, if anything does.
  let interpreter = "";
  let ssh = false;
  let sshConfigNext = false;
  for (const raw of words ?? []) {
    if (/^[;|&()`\n]$/u.test(raw)) {
      atStart = true;
      interpreter = "";
      ssh = false;
      continue;
    }
    const word = raw.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/gu, (_, double, single, plain) =>
      String(double?.replace(/\\(["\\$`])/gu, "$1") ?? single ?? plain),
    );
    if (atStart) {
      if (COMMAND_PREFIXES.test(word) || /^[A-Za-z_]\w*=/u.test(word)) continue;
      atStart = false;
      if (/[\\/]/u.test(word)) files.push(word);
      const name = word.replace(/^.*[\\/]/u, "");
      interpreter = INTERPRETERS.test(name) ? name : "";
      ssh = /^ssh(?:\.exe)?$/iu.test(name);
    } else if (interpreter !== "") {
      const isShell = SHELLS.test(interpreter);
      if (/^-[A-Za-z]*[cemE]$/u.test(word) && !(isShell && word.endsWith("e"))) {
        // The next argument is code, not a file.
        interpreter = isShell ? "code" : "";
      } else if (interpreter === "code") {
        files.push(...startedFiles(word));
        interpreter = "";
      } else if (!word.startsWith("-") && !/^[A-Za-z_]\w*=/u.test(word)) {
        const name = word.replace(/^.*[\\/]/u, "");
        // `env program`: the program takes the interpreter's place.
        const next = interpreter === "env" && !/[\\/]/u.test(word);
        if (!next) files.push(`./${word}`);
        interpreter = interpreter === "env" && INTERPRETERS.test(name) ? name : "";
      }
    } else if (ssh) {
      // An ssh config file can name commands (ProxyCommand).
      if (sshConfigNext) files.push(`./${word}`);
      sshConfigNext = word === "-F";
      if (/^-F./u.test(word)) files.push(`./${word.slice(2)}`);
    }
  }
  return files.map((file) =>
    /^\.\/(?:[\\/~$]|[A-Za-z]:[\\/])/u.test(file) ? file.slice(2) : file,
  );
};

export interface HostGitInspection {
  /** Names of the hooks the config defines (`hook.<name>.command`), in files with untrue conditions too. */
  readonly configuredHooks: ReadonlyArray<string>;
  /** Why Git must not start here, as text for the user. */
  readonly refusal: string | undefined;
}

export interface HostGitLocation {
  readonly cwd: string;
  /** Git's own environment: `HOME`, `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL` and `GIT_DIR` count. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** `--git-dir`, which wins over the environment. */
  readonly gitDir?: string | undefined;
}

const readText = (file: string) =>
  NodeFSP.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "ELOOP"].includes(error.code ?? "")) {
      return undefined;
    }
    throw error;
  });

const lstatOrNull = (path: string) => NodeFSP.lstat(path).catch(() => null);

// Links, sizes and times together tell whether a file must be read again.
const stampOf = async (path: string) => {
  const [link, file] = await Promise.all([
    NodeFSP.lstat(path, { bigint: true }).catch(() => null),
    NodeFSP.stat(path, { bigint: true }).catch(() => null),
  ]);
  return [link, file]
    .map((stat) =>
      stat === null ? "-" : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    )
    .join("/");
};

interface Repository {
  readonly gitDir: string;
  readonly commonDir: string;
  /** The work tree Git found, by its `.git`. */
  readonly top: string | undefined;
}

const repositoryAt = async (gitDir: string, top: string | undefined): Promise<Repository> => {
  const common = (await readText(NodePath.join(gitDir, "commondir")))?.trim();
  return {
    gitDir,
    commonDir: common ? NodePath.resolve(gitDir, common) : gitDir,
    top,
  };
};

/** Git's own search: the nearest folder with a `.git`, or that is a Git directory itself. */
const findRepository = async (location: HostGitLocation): Promise<Repository | undefined> => {
  const named = location.gitDir ?? location.env.GIT_DIR;
  if (named) return repositoryAt(NodePath.resolve(location.cwd, named), location.cwd);
  for (let directory = NodePath.resolve(location.cwd); ;) {
    const dotGit = NodePath.join(directory, ".git");
    const info = await NodeFSP.stat(dotGit).catch(() => null);
    if (info?.isDirectory()) return repositoryAt(dotGit, directory);
    if (info?.isFile()) {
      const target = /^gitdir: (.*?)[\r\n]*$/su.exec((await readText(dotGit)) ?? "")?.[1];
      if (target) return repositoryAt(NodePath.resolve(directory, target), directory);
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

/**
 * Whether a bare repository Git found is a folder of a project's files: anyone who pushes `HEAD`,
 * `objects` and `config` there would write the config of a Git started in that folder.
 */
const isFolderOfProject = async (location: HostGitLocation, bare: Repository) => {
  const outer = await findRepository({
    ...location,
    env: { ...location.env, GIT_DIR: undefined },
    gitDir: undefined,
    cwd: NodePath.dirname(bare.gitDir),
  });
  if (outer?.top === undefined) return false;
  return [outer.gitDir, outer.commonDir].every((dir) => !isInside(bare.gitDir, dir));
};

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
  read: (path: string) => Promise<void>,
): Promise<HostGitInspection> => {
  const home = location.env.HOME ?? location.env.USERPROFILE ?? NodeOS.homedir();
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
  if (repository !== undefined) {
    const { gitDir, commonDir, top } = repository;
    await addReal(gitDirs, gitDir);
    await addReal(gitDirs, commonDir);
    if (top !== undefined) await addReal(roots, top);
    if (NodePath.basename(commonDir) === ".git") await addReal(roots, NodePath.dirname(commonDir));
    // A submodule's Git directory is in its superproject's, whose work tree counts too.
    const superproject = /^(.*?)[\\/]\.git[\\/]modules[\\/]/su.exec(commonDir)?.[1];
    if (superproject) {
      await addReal(roots, superproject);
      await addReal(gitDirs, NodePath.join(superproject, ".git"));
    }
    const worktrees = NodePath.join(commonDir, "worktrees");
    await read(worktrees);
    for (const name of await NodeFSP.readdir(worktrees).catch(() => [])) {
      const linked = (await readText(NodePath.join(worktrees, name, "gitdir")))?.trim();
      if (linked) {
        await addReal(roots, NodePath.dirname(NodePath.resolve(worktrees, name, linked)));
      }
    }
  }

  const inWorkTree = (path: string) =>
    roots.some((root) => isWithin(path, root)) && !gitDirs.some((dir) => isWithin(path, dir));
  /** Whether opening `path` goes through a work tree at any step: a link in one can be replaced. */
  const comesFromWorkTree = async (path: string): Promise<boolean> => {
    if (roots.length === 0) return false;
    let left = NodePath.resolve(path);
    let done = NodePath.parse(left).root;
    let rest = left.slice(done.length).split(NodePath.sep).filter(Boolean);
    if (inWorkTree(left)) return true;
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
      if (inWorkTree(next) || inWorkTree(left)) return true;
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
  const startsFromWorkTree = async (command: string) => {
    for (const file of startedFiles(command)) {
      if (FROM_WORK_TREE.test(file)) return true;
      const path = expandHome(file.replace(/^\$(?:HOME\b|\{HOME\})/u, "~"));
      const base = repository?.top ?? location.cwd;
      if (path !== undefined && (await comesFromWorkTree(NodePath.resolve(base, path))))
        return true;
    }
    return false;
  };

  const seen = new Set<string>();
  /** Reads a config file and what it includes, whether or not an `includeIf` condition holds now. */
  const visit = async (file: string): Promise<string | undefined> => {
    if (seen.has(file)) return undefined;
    seen.add(file);
    await read(file);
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
          return `${file} includes ${path}, a file in the project folder. Agents can change it, and Git config can start programs, so F10 Code doesn't use Git here. Move that file out of the project folder, or remove the include.`;
        }
        const refusal = await visit(path);
        if (refusal !== undefined) return refusal;
        continue;
      }
      const hook = /^hook\.(.+)\.(?:command|event)$/su.exec(key)?.[1];
      if (hook !== undefined) configuredHooks.add(hook);
      const isUrl = /^remote\..*\.(?:push)?url$/su.test(key) && value.startsWith("ext::");
      if (!isUrl && !COMMAND_KEYS.test(key)) continue;
      const isHelper = key.startsWith("credential.");
      // `credential.helper = store` names a program of Git's; `!` and an absolute path are commands.
      if (isHelper && !value.startsWith("!") && !NodePath.isAbsolute(value)) continue;
      if (await startsFromWorkTree(value.replace(/^(?:!|ext::)/u, ""))) {
        return `${file} sets ${key} to a command from the project folder. Agents can change that file, so F10 Code doesn't use Git here. Keep the command outside the project folder, or remove the setting.`;
      }
    }
    return complete
      ? undefined
      : `Git can't read its config file ${file}. Fix the file, then try again.`;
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
  let refusal: string | undefined;
  for (const file of files) {
    refusal = (await comesFromWorkTree(file))
      ? `Your Git config file ${file} is in this project's folder. Agents can change it, and Git config can start programs, so F10 Code doesn't use Git here. Keep that file outside the project folder.`
      : await visit(file);
    if (refusal !== undefined) break;
  }
  return { configuredHooks: [...configuredHooks], refusal };
};

interface Inspected {
  readonly stamps: ReadonlyMap<string, string>;
  readonly result: HostGitInspection;
}

const MAX_CACHED = 512;
const cached = new Map<string, Inspected>();
const running = new Map<string, Promise<HostGitInspection>>();

const inspectCached = async (location: HostGitLocation, key: string) => {
  const repository = await findRepository(location);
  if (
    repository !== undefined &&
    repository.top === undefined &&
    (await isFolderOfProject(location, repository))
  ) {
    return {
      configuredHooks: [],
      refusal: `${repository.gitDir} is a Git repository made of this project's files. Agents can change its config, and Git config can start programs, so F10 Code doesn't use Git here.`,
    };
  }
  const cacheKey = `${key}\0${repository?.gitDir ?? ""}\0${repository?.commonDir ?? ""}\0${repository?.top ?? ""}`;
  const previous = cached.get(cacheKey);
  if (previous !== undefined) {
    const same = await Promise.all(
      Array.from(previous.stamps, async ([path, stamp]) => (await stampOf(path)) === stamp),
    );
    if (same.every(Boolean)) return previous.result;
  }
  // Stamped before the read, so a file that changes meanwhile is read again next time.
  const stamps = new Map<string, string>();
  const result = await inspect(location, repository, async (path) => {
    if (!stamps.has(path)) stamps.set(path, await stampOf(path));
  });
  cached.delete(cacheKey);
  if (cached.size >= MAX_CACHED) cached.delete(cached.keys().next().value!);
  cached.set(cacheKey, { stamps, result });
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
  ].join("\0");
  const inFlight = running.get(key);
  if (inFlight !== undefined) return inFlight;
  const check = inspectCached(location, key).finally(() => running.delete(key));
  running.set(key, check);
  return check;
};
