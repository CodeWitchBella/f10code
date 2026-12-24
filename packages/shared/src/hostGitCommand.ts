/**
 * Which commands from a Git config F10 Code lets Git start. Git runs them in the project folder,
 * where a VM thread can put any file, so a command is accepted only when it is fully understood
 * and nothing it reads there can start a program. Everything else is refused.
 */

export interface CommandWord {
  readonly text: string;
  /** Filled in by the shell when it runs: a variable or another command's output. */
  readonly dynamic: boolean;
}

export type CommandProblem =
  /** Its program is a project file. */
  | "in-project"
  /** Not a tool this file knows, and not named by its full path. */
  | "unknown"
  /** Shell syntax or arguments that could start something else. */
  | "unclear"
  /** Runs code it is given, or finds in the current folder. */
  | "runs-code"
  /** `python -m nbstripout` with a Python that looks in the current folder first. */
  | "python-module"
  /** Starts the version that a file of the project names, as mise and asdf let it. */
  | "shim";

export interface CommandContext {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** Letters of Git's placeholders that it quotes itself; inside quotes those quotes would end. */
  readonly quotedPlaceholders: string;
  /** Whether Git adds a project file's path, which may look like an option. */
  readonly appendsPath: boolean;
  /** Whether a path leads to, or through, a file of a project. */
  readonly isProjectPath: (path: string) => Promise<boolean>;
  /** The program a name stands for on `PATH`; undefined when there is none. */
  readonly findOnPath: (name: string) => Promise<string | undefined>;
  /** The file name of a program with every link followed. */
  readonly realName: (path: string) => Promise<string>;
  /** The beginning of a file; empty when it can't be read. */
  readonly startOf: (path: string) => Promise<string>;
  readonly isAbsolute: (path: string) => boolean;
}

type Token = CommandWord | { readonly op: string };

interface Shell {
  readonly tokens: ReadonlyArray<Token>;
  /** What `$(…)` runs. */
  readonly nested: ReadonlyArray<string>;
}

const VARIABLE = /\$(?:([A-Za-z_]\w*|[1-9@])|\{([A-Za-z_]\w*)\})/uy;
const SUBSTITUTION = /\$\(([^()`\\]*)\)/uy;
const HARMLESS_REDIRECT =
  /(?:[12]?>[ \t]*\/dev\/null|<[ \t]*\/dev\/null|[12]?>&[12])(?=[\s;|&]|$)/uy;

/** Reads the part of shell syntax this file understands; undefined for anything else. */
const readShell = (source: string, context: CommandContext): Shell | undefined => {
  const tokens: Array<Token> = [];
  const nested: Array<string> = [];
  let text = "";
  let inWord = false;
  let dynamic = false;
  let at = 0;
  const endWord = () => {
    if (inWord) tokens.push({ text, dynamic });
    text = "";
    inWord = false;
    dynamic = false;
  };
  const match = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(source);
    if (found !== null) at = pattern.lastIndex;
    return found;
  };
  const hasQuotedPlaceholder = (part: string) =>
    Array.from(context.quotedPlaceholders).some((letter) => part.includes(`%${letter}`));
  /** At a `$`: whether it is a form this file knows. */
  const expand = (quoted: boolean) => {
    const variable = match(VARIABLE);
    if (variable !== null) {
      if ((variable[1] ?? variable[2]) === "HOME") text += context.home;
      else dynamic = true;
      return true;
    }
    const substitution = match(SUBSTITUTION);
    if (substitution !== null) {
      nested.push(substitution[1]!);
      dynamic = true;
      return true;
    }
    const next = source[at + 1];
    if (next === undefined ? quoted : !/[\s/]/u.test(next) && !(quoted && next === '"')) {
      return false;
    }
    text += "$";
    at++;
    return true;
  };
  while (at < source.length) {
    const char = source[at]!;
    if (!inWord && match(HARMLESS_REDIRECT) !== null) continue;
    if (char === " " || char === "\t") {
      endWord();
      at++;
    } else if (/[;\n|&]/u.test(char)) {
      endWord();
      const op = source.startsWith(char.repeat(2), at) && /[|&]/u.test(char) ? char + char : char;
      if (op === "&") return undefined;
      tokens.push({ op });
      at += op.length;
    } else if (char === "'") {
      const end = source.indexOf("'", at + 1);
      if (end === -1) return undefined;
      const part = source.slice(at + 1, end);
      if (hasQuotedPlaceholder(part)) return undefined;
      text += part;
      inWord = true;
      at = end + 1;
    } else if (char === '"') {
      inWord = true;
      const start = ++at;
      while (source[at] !== '"') {
        const next = source[at];
        if (next === undefined || next === "`") return undefined;
        if (next === "$") {
          if (!expand(true)) return undefined;
        } else if (next === "\\") {
          const escaped = source[at + 1];
          if (escaped === undefined || escaped === "\n") return undefined;
          text += /["\\$`]/u.test(escaped) ? escaped : `\\${escaped}`;
          at += 2;
        } else {
          text += next;
          at++;
        }
      }
      if (hasQuotedPlaceholder(source.slice(start, at))) return undefined;
      at++;
    } else if (char === "\\") {
      const escaped = source[at + 1];
      if (escaped === undefined || escaped === "\n") return undefined;
      // It would escape the first quote Git puts around the value.
      if (escaped === "%" && context.quotedPlaceholders !== "") return undefined;
      text += escaped;
      inWord = true;
      at += 2;
    } else if (char === "$") {
      inWord = true;
      if (!expand(false)) return undefined;
    } else if (char === "~" && !inWord) {
      if (!/^~(?:[/\s;|&]|$)/u.test(source.slice(at, at + 2))) return undefined;
      text = context.home;
      inWord = true;
      at++;
    } else if (/[[\]]/u.test(char) && !inWord && /^.(?:[\s;]|$)/u.test(source.slice(at, at + 2))) {
      // `[ … ]`, the test command.
      text = char;
      inWord = true;
      at++;
    } else if (/[`(){}<>*?[\]\r]/u.test(char) || (char === "#" && !inWord)) {
      return undefined;
    } else {
      text += char;
      inWord = true;
      at++;
    }
  }
  endWord();
  return { tokens, nested };
};

/** `f() { …; }; f`, the usual shape of a credential helper written in the config itself. */
const FUNCTION =
  /^\s*([A-Za-z_]\w*)\s*\(\)\s*\{\s(.*)[;\n]\s*\}\s*;\s*\1(?:\s+"?\$@"?)?\s*;?\s*$/su;

// They change how text is read or shown, not what starts.
const HARMLESS_VARIABLE = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ)=/u;

const SED_DELIMITER = /[/|,#:@!%_+~=]/u;
const SED_COMMAND_END = /[\s;}]|$/uy;

/**
 * Whether a sed script only edits text: `e` and `s///e` start programs, `w` writes files. Knows the
 * common commands, and refuses a delimiter inside brackets, which sed versions read differently.
 */
const isTextOnlySedScript = (script: string): boolean => {
  let at = 0;
  const match = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(script);
    if (found !== null) at = pattern.lastIndex;
    return found;
  };
  const skipTo = (delimiter: string, isRegex: boolean) => {
    for (; at < script.length; at++) {
      const char = script[at]!;
      if (char === "\n") return false;
      if (char === delimiter) {
        at++;
        return true;
      }
      if (char === "\\") {
        at++;
        if (script[at] === undefined) return false;
      } else if (isRegex && char === "[") {
        const end = script.indexOf("]", at + (script[at + 1] === "^" ? 3 : 2));
        if (end === -1 || /[\\\n]/u.test(script.slice(at, end))) return false;
        if (script.slice(at, end).includes(delimiter)) return false;
        at = end;
      }
    }
    return false;
  };
  const skipAddress = () => {
    if (match(/\d+(?:~\d+)?|\$/uy) !== null) return true;
    if (script[at] !== "/") return false;
    at++;
    return skipTo("/", true) && match(/[IM]*/uy) !== null;
  };
  while (match(/[\s;]*/uy) !== null && at < script.length) {
    if (/[\d$/]/u.test(script[at]!)) {
      if (!skipAddress()) return false;
      if (match(/\s*,\s*/uy) !== null && match(/[+~]\d+/uy) === null && !skipAddress()) {
        return false;
      }
    }
    match(/\s*!?\s*/uy);
    const command = script[at++];
    if (command === "{") continue;
    if (command === "s" || command === "y") {
      const delimiter = script[at++];
      if (delimiter === undefined || !SED_DELIMITER.test(delimiter)) return false;
      if (!skipTo(delimiter, command === "s") || !skipTo(delimiter, false)) return false;
      if (command === "s") match(/[gpIiMm\d]*/uy);
    } else if (command === "q") {
      match(/\s*\d*/uy);
    } else if (command === undefined || !/[dDgGhHnNpPx=}]/u.test(command)) {
      return false;
    }
    SED_COMMAND_END.lastIndex = at;
    if (!SED_COMMAND_END.test(script)) return false;
  }
  return true;
};

type ToolRule = (
  args: ReadonlyArray<CommandWord>,
  context: CommandContext,
) => boolean | Promise<boolean>;

const isPath = (word: CommandWord) => word.dynamic || /%[fP]/u.test(word.text);

/** For tools with an option that starts a program: a file name must not be read as an option. */
const pathsAreNoOptions = (args: ReadonlyArray<CommandWord>, context: CommandContext) => {
  const end = args.findIndex(({ text, dynamic }) => text === "--" && !dynamic);
  return end === -1 ? !context.appendsPath && !args.some(isPath) : !args.slice(0, end).some(isPath);
};

const sed: ToolRule = (args, context) => {
  if (!pathsAreNoOptions(args, context)) return false;
  const scripts: Array<CommandWord> = [];
  const operands: Array<CommandWord> = [];
  let sandbox = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    const { text } = word;
    const long = /^--expression=(.*)$/su.exec(text)?.[1];
    if (text === "--") {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (text === "--sandbox") sandbox = true;
    else if (long !== undefined) scripts.push({ ...word, text: long });
    else if (/^-[nEruzs]*e$/u.test(text) || text === "--expression") {
      const script = args[++index];
      if (script === undefined) return false;
      scripts.push(script);
    } else if (!text.startsWith("-")) operands.push(word);
    else if (
      !/^(?:-[nEruzs]+|--(?:quiet|silent|posix|regexp-extended|null-data|unbuffered|separate))$/u.test(
        text,
      )
    ) {
      return false;
    }
  }
  if (scripts.length === 0) scripts.push(...operands.slice(0, 1));
  // GNU sed refuses `e`, `r` and `w` itself in its sandbox.
  return sandbox || scripts.every(({ text, dynamic }) => !dynamic && isTextOnlySedScript(text));
};

const SSH_FLAG = /[46AaCfGgKkMNnqsTtVvXxYy]/u;
const SSH_OPTION = /[BbcDEeFIiJLlmOoPpQRSWw]/u;

const ssh: ToolRule = async (args, context) => {
  for (let index = 0; index < args.length; index++) {
    const { text, dynamic } = args[index]!;
    if (dynamic || text === "--") return false;
    if (!text.startsWith("-")) continue;
    // Flags can share a word with the option that ends it: `-To Name=value`.
    let end = 1;
    while (SSH_FLAG.test(text[end] ?? "")) end++;
    const flag = text[end];
    if (flag === undefined) continue;
    const value = text.slice(end + 1) || args[++index]?.text;
    if (!SSH_OPTION.test(flag) || value === undefined) return false;
    // A config file can name commands, and a provider is a library ssh loads.
    if ((flag === "F" || flag === "I") && (await context.isProjectPath(value))) return false;
    if (flag !== "o") continue;
    const parsed = /^\s*(\w+)(?:\s*=\s*|\s+)(.*)$/su.exec(value);
    if (parsed === null) return false;
    const [, name = "", setting = ""] = parsed;
    if (/provider$/iu.test(name) && (await context.isProjectPath(setting))) return false;
    if (/command$/iu.test(name) && setting !== "none") {
      const inner = { ...context, quotedPlaceholders: "", appendsPath: false };
      if ((await commandProblem(setting.replace(/^"(.*)"$/su, "$1"), inner)) !== undefined) {
        return false;
      }
    }
  }
  return true;
};

const python: ToolRule = (args) => {
  const words = args[0]?.text === "-I" ? args.slice(1) : args;
  return words[0]?.text === "-m" && words[1]?.text === "nbstripout";
};

// Its folder's `gpg.conf` and these options name programs; gpg takes any unique beginning of a name.
const GPG_READS = ["homedir", "options", "exec-path", "load-extension"];
const GPG_STARTS = ["agent-program", "dirmngr-program", "keyboxd-program", "photo-viewer"];

const gpg: ToolRule = async (args, context) => {
  if (!pathsAreNoOptions(args, context)) return false;
  for (const [index, { text }] of args.entries()) {
    if (text === "--") break;
    const [, option, inline] = /^--([\w-]+)(?:=(.*))?$/su.exec(text) ?? [];
    if (option === undefined) continue;
    const named = (names: ReadonlyArray<string>) => names.some((name) => name.startsWith(option));
    if (named(GPG_STARTS)) return false;
    if (named(GPG_READS) && (await context.isProjectPath(inline ?? args[index + 1]?.text ?? ""))) {
      return false;
    }
  }
  return true;
};

/** They load the library an option names. */
const sshKeys: ToolRule = async (args, context) =>
  !args.some(({ dynamic }) => dynamic) && !(await namesProjectFile(args, context));

const any: ToolRule = () => true;

/**
 * Tools accepted by name, and what each reads in the project folder:
 * nothing (the shell's own, cat, tr, grep, jq, difft, gpg, ssh, ssh-add, nc and askpass), only
 * data (nbstripout, sops, mergiraf, git-crypt), or Git config, which is checked as a whole
 * (git, git-lfs, delta). Git LFS takes no command from `.lfsconfig`.
 */
const TOOLS: Readonly<Record<string, ToolRule>> = {
  echo: any,
  printf: any,
  test: any,
  "[": any,
  true: any,
  false: any,
  ":": any,
  cat: any,
  tr: any,
  grep: any,
  sleep: any,
  // jq programs can't start others.
  jq: any,
  sed,
  "git-lfs": any,
  "git-crypt": any,
  git: ([command]) =>
    /^(?:lfs|crypt|merge-file|stripspace|upload-pack|receive-pack|credential-[\w-]+)$/u.test(
      command?.text ?? "",
    ),
  gh: (args) => args[0]?.text === "auth" && args[1]?.text === "git-credential",
  glab: (args) => args[0]?.text === "auth" && args[1]?.text === "git-credential",
  aws: (args) =>
    /(?:^| )codecommit credential-helper(?: |$)/u.test(args.map(({ text }) => text).join(" ")),
  gpg,
  gpg2: gpg,
  gpgsm: gpg,
  smimesign: any,
  "ssh-keygen": sshKeys,
  "ssh-add": sshKeys,
  "ssh-askpass": any,
  ksshaskpass: any,
  ssh,
  nc: (args) => !args.some(({ text, dynamic }) => dynamic || /^-[^-]*[ce]|^--.*exec/u.test(text)),
  delta: any,
  difft: any,
  mergiraf: any,
  nbstripout: any,
  // `exec-env` and `exec-file` start a command. Its config in the project names keys, not programs.
  sops: (args) =>
    !args.some(
      ({ text, dynamic }) => dynamic || /^(?:exec-(?:env|file)|edit|publish)$/u.test(text),
    ),
};

const PYTHON = /^python(?:\d[\d.]*)?$/u;

// They run code they are given, or that they find in the current folder. Refused by full path too.
const RUNS_CODE = new RegExp(
  `^(?:${[
    "env|xargs|timeout|nice|ionice|nohup|setsid|stdbuf|time|command|exec|eval|source|\\.|if|sudo|doas|su|find|parallel|watch|strace|ltrace|gdb|flock|script|expect|chroot|unshare|busybox|toybox",
    "(?:ba|da|z|k|mk|fi|a|c|tc|k?r)?sh|nu|elvish|xonsh|cmd|pwsh|powershell|wscript|cscript|osascript",
    "node|nodejs|bun|bunx|deno|tsx|ts-node|npx|npm|pnpm|pnpx|yarn|corepack|prettier|eslint|biome|husky|lint-staged",
    "py|pythonw?[\\d.]*|pypy[\\d.]*|ipython|uv|uvx|pipx|poetry|pdm|hatch|pipenv|rye|conda|mamba|micromamba|pixi|tox|jupyter(?:-.*)?|nbdime|git-nb.*driver|black|ansible.*|pre-commit",
    "ruby[\\d.]*|irb|bundle|rake|gem|perl[\\d.]*|php[\\d.]*|composer|lua(?:jit)?[\\d.]*|tclsh[\\d.]*|wish|guile|R|Rscript|julia|swift|dart|groovy|scala|clojure|bb|ghc|runghc|runhaskell|stack|cabal|elixir|mix|erl|escript|ocaml|dune",
    "[gmn]?awk|original-awk|ed|ex|vi|vim|nvim|emacs|emacsclient|m4|dc",
    "g?make|cmake|ninja|just|task|mise|asdf|rtx|direnv|devbox|nix.*|cargo|rustc|go|java|gradlew?|mvnw?|dotnet|msbuild|bazel|buck2?|meson",
    "docker|podman|docker-compose|kubectl|vagrant|op|aws-vault|doppler|infisical|dotenv|dotenvx|chezmoi",
  ].join("|")})$`,
  "iu",
);

const SHIM_MANAGER = /^(?:mise|asdf|rtx)$/u;
const SHIM_SCRIPT = /\b(?:mise|asdf|rtx)["']?\s+(?:exec|x)\b/u;

const nameOf = (path: string, platform: NodeJS.Platform) =>
  path
    .replace(platform === "win32" ? /^.*[\\/]/su : /^.*\//su, "")
    .replace(/\.(?:exe|cmd|bat|com)$/iu, "")
    .toLowerCase();

/** Whether a program is a stand-in of mise or asdf, which starts the version a project's file names. */
export const isShim = async (
  file: string,
  { platform, realName, startOf }: Pick<CommandContext, "platform" | "realName" | "startOf">,
) =>
  SHIM_MANAGER.test(nameOf(await realName(file), platform)) ||
  SHIM_SCRIPT.test(await startOf(file));

const NAMES_CODE = /\.(?:[cm]?[jt]s|py|rb|pl|php|lua|sh|bash|awk)$/iu;

/** What a program this file doesn't know does with a project file is anyone's guess. */
const namesProjectFile = async (args: ReadonlyArray<CommandWord>, context: CommandContext) => {
  for (const { text, dynamic } of args) {
    const value = text.replace(/^--?[\w-]+=/u, "");
    if (dynamic || !(/[\\/]/u.test(value) || NAMES_CODE.test(value))) continue;
    if (await context.isProjectPath(value)) return true;
  }
  return false;
};

const simpleCommandProblem = async (
  words: ReadonlyArray<CommandWord>,
  context: CommandContext,
): Promise<CommandProblem | undefined> => {
  const first = words.findIndex(({ text }) => !HARMLESS_VARIABLE.test(text));
  const program = words[first];
  if (program === undefined) return undefined;
  if (program.dynamic || /^[A-Za-z_]\w*=/u.test(program.text)) return "unclear";
  const args = words.slice(first + 1);
  const named = (context.platform === "win32" ? /[\\/]/u : /\//u).test(program.text);
  const name = nameOf(program.text, context.platform);
  if (named && !context.isAbsolute(program.text)) return "in-project";

  const rule = Object.hasOwn(TOOLS, name) ? TOOLS[name] : PYTHON.test(name) ? python : undefined;
  if (rule === undefined && RUNS_CODE.test(name)) return "runs-code";
  // Git's name for a helper: `git credential-store` starts `git-credential-store`.
  if (rule === undefined && !named && !/^git-credential-[\w.-]+$/u.test(name)) return "unknown";

  const path = named ? program.text : await context.findOnPath(program.text);
  const subcommand = name === "git" ? args[0]?.text : undefined;
  for (const file of [
    path,
    // Git starts `git-lfs` for `git lfs`.
    subcommand === undefined ? undefined : await context.findOnPath(`git-${subcommand}`),
  ]) {
    if (file === undefined) continue;
    if (await context.isProjectPath(file)) return "in-project";
    if (await isShim(file, context)) return "shim";
  }
  if (rule !== undefined) {
    if (!(await rule(args, context))) return rule === python ? "runs-code" : "unclear";
    if (rule !== python || path === undefined) return undefined;
    // From 3.11, `PYTHONSAFEPATH`, which Git here gets, keeps the current folder out.
    const minor = /^python3\.(\d+)$/u.exec(
      nameOf(await context.realName(path), context.platform),
    )?.[1];
    return Number(minor ?? 0) >= 11 ? undefined : "python-module";
  }
  if (
    path !== undefined &&
    RUNS_CODE.test(nameOf(await context.realName(path), context.platform))
  ) {
    return "runs-code";
  }
  return (await namesProjectFile(args, context)) ? "unclear" : undefined;
};

/** Why Git must not run a shell command from its config; undefined when it may. */
export const commandProblem = async (
  command: string,
  context: CommandContext,
): Promise<CommandProblem | undefined> => {
  const shell = readShell(FUNCTION.exec(command)?.[2] ?? command, context);
  if (shell === undefined) return "unclear";
  for (const nested of shell.nested) {
    const problem = await commandProblem(nested, { ...context, appendsPath: false });
    if (problem !== undefined) return problem;
  }
  let words: Array<CommandWord> = [];
  for (const token of [...shell.tokens, { op: ";" }]) {
    if ("text" in token) {
      words.push(token);
      continue;
    }
    const problem = await simpleCommandProblem(words, context);
    if (problem !== undefined) return problem;
    words = [];
  }
  return undefined;
};

/** The same for a setting that holds only a program, which Git starts without a shell. */
export const programProblem = (program: string, context: CommandContext) =>
  simpleCommandProblem([{ text: program, dynamic: false }], context);

/** The same for a setting that holds only the arguments of a program named elsewhere. */
export const argumentsProblem = async (
  args: string,
  context: CommandContext,
): Promise<CommandProblem | undefined> => {
  const shell = readShell(args, context);
  const words = shell?.tokens.filter((token) => "text" in token);
  return shell === undefined ||
    words?.length !== shell.tokens.length ||
    shell.nested.length > 0 ||
    (await namesProjectFile(words, context))
    ? "unclear"
    : undefined;
};
