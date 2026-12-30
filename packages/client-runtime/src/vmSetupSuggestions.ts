import {
  isVmInternalHostName,
  normalizeVmHostName,
  vmAllowlistRow,
  type VmDownloadAccess,
  vmHostReach,
  VmNetworkAllowlist,
  type VmNetworkAllowlistEntry,
  type VmSetup,
  VmSetupPattern,
} from "@t3tools/contracts/vm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { setVmHost, suggestedVmDownload } from "./vmAccess.ts";

/** The package managers whose caches a setup can fill, by the lockfile that shows a project uses one. */
const LOCKFILES = { pnpm: "pnpm-lock.yaml", cargo: "Cargo.lock", uv: "uv.lock" } as const;
export type VmSetupTool = keyof typeof LOCKFILES;

export const vmSetupLockfile = (tool: VmSetupTool): string => LOCKFILES[tool];

const isPattern = Schema.is(VmSetupPattern);

/** The tools with a lockfile among the project folder's own entries. An ignored one is in no commit. */
export const vmSetupTools = (names: ReadonlySet<string>): ReadonlyArray<VmSetupTool> =>
  (Object.keys(LOCKFILES) as ReadonlyArray<VmSetupTool>).filter((tool) =>
    names.has(LOCKFILES[tool]),
  );

// Any branch can choose these commands. A match that left its line would take seconds on a long script.
const FILLS_CACHE: Readonly<Record<VmSetupTool, RegExp>> = {
  pnpm: /^[^#\r\n\u2028\u2029]*\bpnpm (?:fetch|install|i)\b/mu,
  cargo: /^[^#\r\n\u2028\u2029]*\bcargo (?:fetch|build)\b/mu,
  uv: /^[^#\r\n\u2028\u2029]*\buv sync\b/mu,
};

/** Whether commands already do what the tool's suggestion is for. */
export const fillsVmSetupCache = (tool: VmSetupTool, run: string): boolean =>
  FILLS_CACHE[tool].test(run);

/** The project's files that say which versions and hosts a suggestion needs. Any may be missing. */
export const vmSetupSuggestionReads = (
  tool: VmSetupTool,
  names: ReadonlySet<string>,
): ReadonlyArray<string> =>
  [LOCKFILES[tool], ...{ pnpm: ["package.json"], cargo: [], uv: [".python-version"] }[tool]].filter(
    (name) => names.has(name),
  );

export interface VmSetupSuggestion {
  readonly setup: VmSetup;
  /** What the commands download from. */
  readonly hosts: ReadonlyArray<string>;
  /** What the lockfile downloads from and no allowlist entry can name, such as an IP address. */
  readonly unreachable: ReadonlyArray<string>;
}

const isAllowlist = Schema.is(VmNetworkAllowlist);
/** A `*` in a URL is a name nobody downloads from, but as an entry it would allow many. */
const isAllowable = (host: string) =>
  !host.includes("*") && !isVmInternalHostName(host) && isAllowlist([host]);

const COMPILER = ["apt-get update", "apt-get install -y build-essential"];

const hostsIn = (text: string, urls: RegExp) =>
  [...text.matchAll(urls)].flatMap(([, url]) => {
    if (url === undefined || !URL.canParse(url)) return [];
    const { hostname, port } = new URL(url);
    // The proxy only connects to port 443, so a name with another is no entry.
    return [`${normalizeVmHostName(hostname)}${port === "" ? "" : `:${port}`}`];
  });

/** Patterns that still match after a tarball's version or a folder's sibling changes. */
function localPnpmPackages(lockfile: string): ReadonlyArray<string> {
  const paths = (pattern: RegExp) =>
    [...lockfile.matchAll(pattern)].map(([, path]) => path!.replace(/['"]/gu, ""));
  const parent = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  const siblings = new Map<string, number>();
  const folders = paths(
    /^ {4}resolution: \{directory: ([^,}\r\n\u2028\u2029]+), type: directory\}/gmu,
  );
  for (const path of folders) {
    siblings.set(parent(path), (siblings.get(parent(path)) ?? 0) + 1);
  }
  return [
    ...paths(/\btarball: '?file:([^,}]+)/gu).map(
      (path) => `${parent(path)}*${/\.[^./]+$/u.exec(path)?.[0] ?? ""}`,
    ),
    ...folders.map((path) =>
      (siblings.get(parent(path)) ?? 0) > 1
        ? `${parent(path)}*/package.json`
        : `${path}/package.json`,
    ),
  ];
}

const decodeDevEngines = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      devEngines: Schema.Struct({
        packageManager: Schema.Struct({ name: Schema.Literal("pnpm"), version: Schema.String }),
      }),
    }),
  ),
);

function pnpmSuggestion(names: ReadonlySet<string>, files: ReadonlyMap<string, string>) {
  const lockfile = files.get(LOCKFILES.pnpm) ?? "";
  const manifest = files.get("package.json") ?? "";
  // The exact version, or at least its major, or pnpm reads another configuration file or uses a
  // store of another format. It becomes part of a root script, so nothing else from the file may
  // get through.
  const exact = /"packageManager"\s*:\s*"pnpm@(\d+\.\d+\.\d+(?:-[a-z\d.-]+)?)["+]/iu.exec(
    manifest,
  )?.[1];
  const range = Option.getOrUndefined(decodeDevEngines(manifest))?.devEngines.packageManager
    .version;
  const version = exact ?? /^[\^~>=v ]*(\d{1,4})(?![\d])/u.exec(range ?? "")?.[1];
  return {
    copy: [
      LOCKFILES.pnpm,
      ...["pnpm-workspace.yaml", ".npmrc"].filter((name) => names.has(name)),
      ...(names.has("patches") ? ["patches/**"] : []),
      ...localPnpmPackages(lockfile),
    ],
    run: [
      `npm install -g pnpm${version === undefined ? "" : `@${version}`}`,
      // pnpm's default is a store beside the project, which a setup doesn't keep.
      "pnpm config set --global store-dir /home/agent/.local/share/pnpm/store",
      "pnpm fetch --ignore-scripts",
    ],
    hosts: [
      "registry.npmjs.org",
      ...hostsIn(lockfile, /\b(?:tarball|repo): '?(?:git\+)?(https:[^,}'\s]+)/gu),
    ],
  };
}

function cargoSuggestion(names: ReadonlySet<string>, files: ReadonlyMap<string, string>) {
  const toolchain = names.has("rust-toolchain.toml") || names.has("rust-toolchain");
  return {
    copy: [
      LOCKFILES.cargo,
      "**/Cargo.toml",
      ...(toolchain ? ["rust-toolchain*"] : []),
      ...(names.has(".cargo") ? [".cargo/config.toml"] : []),
    ],
    run: [
      ...COMPILER,
      // With a toolchain file, `cargo fetch` installs that one.
      `curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal ${
        toolchain ? "--default-toolchain none" : "-c rustfmt -c clippy"
      } --no-modify-path`,
      "ln -s ~/.cargo/bin/* /usr/local/bin/",
      "# cargo fetch wants every crate to have source files, so give each empty ones, and drop the",
      "# [[bin]], [[test]] and [[bench]] tables that name others.",
      String.raw`find . -name Cargo.toml -execdir sed -i '/^default-run/d; /^\[\[/,/^\[[^[]/{/^\[[^[]/!d}' {} \; -execdir mkdir -p src \; -execdir touch src/lib.rs build.rs \;`,
      "cargo fetch --locked",
    ],
    hosts: [
      "index.crates.io",
      "static.crates.io",
      "sh.rustup.rs",
      "static.rust-lang.org",
      ...hostsIn(
        files.get(LOCKFILES.cargo) ?? "",
        /^source = "(?:git|sparse|registry(?!\+https:\/\/github\.com\/rust-lang\/crates\.io-index"))\+(https:[^"]+)"/gmu,
      ),
    ],
  };
}

const DEFAULT_PYTHON_MINOR = 13;

/**
 * The newest Python 3 that every locked package with compiled wheels has one for. A newer one makes
 * uv compile the rest, which fails without a compiler.
 */
function newestPythonMinor(packages: ReadonlyArray<string>): number | undefined {
  const newest = new Map<string, number>();
  for (const block of packages) {
    const name = /^name = "([^"]+)"/mu.exec(block)?.[1];
    const wheels = [...block.matchAll(/\/([^/"]+\.whl)"/gu)]
      .map(([, file]) => file!)
      .filter((file) => /manylinux|-linux_|-any\.whl$/u.test(file));
    if (name === undefined || wheels.some((file) => /-abi3-|-py[23][^-]*-/u.test(file))) continue;
    for (const file of wheels) {
      const minor = Number(/-cp3(\d+)-cp3\d+-/u.exec(file)?.[1]);
      if (minor > (newest.get(name) ?? 0)) newest.set(name, minor);
    }
  }
  return newest.size === 0 ? undefined : Math.min(...newest.values());
}

function uvSuggestion(names: ReadonlySet<string>, files: ReadonlyMap<string, string>) {
  const lockfile = files.get(LOCKFILES.uv) ?? "";
  const [head = "", ...packages] = lockfile.split(/^\[\[package\]\]$/mu);
  const newest = newestPythonMinor(packages);
  const requires = /^requires-python = "([^"]*)"/mu.exec(head)?.[1] ?? "";
  const bound = (pattern: RegExp) => {
    const minor = pattern.exec(requires)?.[1];
    return minor === undefined ? undefined : Number(minor);
  };
  const below = bound(/<\s*3\.(\d+)(?!\d|\.[1-9])/u);
  const atMost = bound(/(?:==|~=|<=|<)\s*3\.(\d+)\.[\d*]/u);
  const minor = Math.max(
    Math.min(
      newest ?? DEFAULT_PYTHON_MINOR,
      below === undefined ? Infinity : below - 1,
      atMost ?? Infinity,
    ),
    bound(/>=?\s*3\.(\d+)/u) ?? 0,
  );
  const pinned = names.has(".python-version");
  const pinnedMinor = Number(/3\.(\d+)/u.exec(files.get(".python-version") ?? "")?.[1]);
  const compiles =
    (pinned && newest !== undefined && pinnedMinor > newest) ||
    packages.some((block) => /^sdist = /mu.test(block) && !/^wheels = /mu.test(block));
  return {
    copy: [LOCKFILES.uv, "pyproject.toml", ...(pinned ? [".python-version"] : [])],
    run: [
      ...(compiles ? COMPILER : []),
      ...(pinned ? [] : [`uv python install 3.${minor}`]),
      "uv sync --frozen --no-install-local --all-packages",
    ],
    hosts: [
      "pypi.org",
      "files.pythonhosted.org",
      "releases.astral.sh",
      ...hostsIn(lockfile, /\b(?:registry|git|url) = "(https:[^"]+)"/gu),
    ],
  };
}

/**
 * The files and commands that fill a tool's cache. `names` are the project folder's own entries and
 * `files` the contents of `vmSetupSuggestionReads`. `aptHost` is where the VM image's apt installs from.
 */
export function vmSetupSuggestion(
  tool: VmSetupTool,
  names: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  aptHost: string,
): VmSetupSuggestion {
  const { copy, run, hosts } = {
    pnpm: pnpmSuggestion,
    cargo: cargoSuggestion,
    uv: uvSuggestion,
  }[tool](names, files);
  const all = [...new Set([...hosts, ...(run.includes(COMPILER[1]!) ? [aptHost] : [])])];
  return {
    setup: { copy: [...new Set(copy)].filter((path) => isPattern(path)), run: run.join("\n") },
    hosts: all.filter(isAllowable),
    unreachable: all.filter((host) => !isAllowable(host)),
  };
}

/** Both setups as one, `base` first, without what `base` already has. */
export function addVmSetup(base: VmSetup, added: VmSetup): VmSetup {
  return {
    copy: [...new Set([...base.copy, ...added.copy])],
    run: `\n${base.run}\n`.includes(`\n${added.run}\n`)
      ? base.run
      : [base.run, added.run].filter((run) => run !== "").join("\n\n"),
  };
}

export interface MissingVmHost {
  readonly host: string;
  /** Undefined for all requests. */
  readonly download: VmDownloadAccess | undefined;
}

/** Those of `hosts` that the allowlist blocks, each as it would be added. */
export function missingVmHosts(
  allowlist: ReadonlyArray<VmNetworkAllowlistEntry>,
  hosts: ReadonlyArray<string>,
): ReadonlyArray<MissingVmHost> {
  const rows = allowlist.map(vmAllowlistRow);
  const reachable = {
    allowlist: rows.flatMap(({ entry, download }) => (download === undefined ? [entry] : [])),
    downloadHosts: rows.flatMap(({ entry, download }) =>
      download === undefined ? [] : [{ host: entry, ...download }],
    ),
  };
  return hosts
    .filter((host) => vmHostReach(reachable, host) === "blocked")
    .map((host) => ({ host, download: suggestedVmDownload(host) }));
}

export const allowVmHosts = (
  allowlist: ReadonlyArray<VmNetworkAllowlistEntry>,
  missing: ReadonlyArray<MissingVmHost>,
): ReadonlyArray<VmNetworkAllowlistEntry> =>
  missing.reduce<ReadonlyArray<VmNetworkAllowlistEntry>>(
    (list, { host, download }) => setVmHost(list, host, download ?? "all"),
    allowlist,
  );
