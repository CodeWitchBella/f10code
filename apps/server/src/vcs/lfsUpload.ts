import { GitCommandError } from "@t3tools/contracts/git";
import { parseGitConfig } from "@t3tools/shared/hostGit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

const LFS_CONFIG_FILE = ".lfsconfig";

interface LfsServer {
  readonly host: string;
  /** Empty where the scheme's own port is used. */
  readonly port: string;
  readonly scheme: "http" | "https" | "ssh";
  /** The repository, however the address spells it. */
  readonly repository: string;
}

/** Undefined for a local path, or an address Git LFS would run something for. */
const serverOf = (address: string): LfsServer | undefined => {
  const repositoryOf = (path: string) =>
    path
      .replace(/^\/+|\/+$/gu, "")
      .replace(/\/info\/lfs$/u, "")
      .replace(/\.git$/u, "");
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (url !== undefined && /^(?:https?|ssh|git\+ssh|ssh\+git):$/u.test(url.protocol)) {
    if (url.hostname === "" || url.search !== "" || url.hash !== "") return undefined;
    const scheme = url.protocol.includes("ssh")
      ? "ssh"
      : url.protocol === "http:"
        ? "http"
        : "https";
    return {
      host: url.hostname.toLowerCase(),
      port: scheme === "ssh" && url.port === "22" ? "" : url.port,
      scheme,
      repository: repositoryOf(url.pathname),
    };
  }
  // `user@host:path`, as Git writes an SSH address.
  const match = /^(?:[^/:@]+@)?([^/:@]+):(?!\/\/|:)(.*)$/su.exec(address);
  return match === null
    ? undefined
    : {
        host: match[1]!.toLowerCase(),
        port: "",
        scheme: "ssh",
        repository: repositoryOf(match[2]!),
      };
};

/**
 * Whether an address leads to the remote's own repository. For a remote over SSH the same host's
 * standard HTTPS port counts too: that is where Git LFS sends its files.
 */
export const isRemotesLfsAddress = (address: string, remoteUrl: string) => {
  const wanted = serverOf(address);
  const remote = serverOf(remoteUrl);
  return (
    wanted !== undefined &&
    remote !== undefined &&
    wanted.host === remote.host &&
    wanted.repository === remote.repository &&
    (wanted.scheme === remote.scheme
      ? wanted.port === remote.port
      : remote.scheme === "ssh" && wanted.scheme === "https" && wanted.port === "")
  );
};

/** The remote and refspec a push names. */
export const pushTarget = (args: ReadonlyArray<string>) => {
  const [remote, refspec] = args
    .slice(args.indexOf("push") + 1)
    .filter((arg) => !arg.startsWith("-"));
  return { remote, refspec };
};

/** Where Git LFS sends files for a remote with no address of its own. */
const defaultAddress = (remoteUrl: string) =>
  /^https?:\/\//iu.test(remoteUrl)
    ? `${remoteUrl.replace(/\/$/u, "").replace(/(?:\.git)?$/u, ".git")}/info/lfs`
    : remoteUrl;

/**
 * Uploads what a push needs from Git LFS, which its `pre-push` hook would do if hooks ran here.
 * Fails instead of letting pointers reach the remote without their files. A VM thread can write
 * the project's `.lfsconfig`, and the upload carries the user's credentials: an address in it
 * counts only for the remote's own repository, and the one used is fixed on the command line.
 */
export const uploadLfsFiles = Effect.fn("GitVcsDriver.uploadLfsFiles")(function* (input: {
  readonly push: GitVcsDriver.ExecuteGitInput;
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const { push } = input;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const operation = `${push.operation}.lfs`;
  const run = (args: ReadonlyArray<string>, options: Partial<GitVcsDriver.ExecuteGitInput> = {}) =>
    input.execute({
      operation,
      cwd: push.cwd,
      args,
      ...(push.env === undefined ? {} : { env: push.env }),
      allowNonZeroExit: true,
      ...options,
    });
  const refuse = (detail: string, cause?: GitCommandError) =>
    new GitCommandError({
      operation,
      command: "git lfs pre-push",
      cwd: push.cwd,
      detail: `${detail} Nothing was pushed.`,
      ...(cause?.reason === undefined ? {} : { reason: cause.reason }),
      ...(cause === undefined ? {} : { cause }),
    });

  const { remote, refspec } = pushTarget(push.args);
  const [source = "HEAD", target = source] = (refspec ?? "HEAD").replace(/^\+/u, "").split(":");
  const commit = (yield* run([
    "rev-parse",
    "--verify",
    "--quiet",
    `${source}^{commit}`,
  ])).stdout.trim();
  // An unborn or missing source: the push itself says so.
  if (commit === "") return;
  const usesLfs =
    (yield* fileSystem
      .exists(path.join(input.gitCommonDir, "lfs"))
      .pipe(Effect.orElseSucceed(() => false))) ||
    (yield* run([
      "grep",
      "--quiet",
      "--fixed-strings",
      "-e",
      "filter=lfs",
      commit,
      "--",
      ":(top,glob)**/.gitattributes",
    ])).exitCode === 0;
  if (!usesLfs) return;

  if ((yield* run(["lfs", "version"])).exitCode !== 0) {
    const pointers = yield* run([
      "log",
      "--max-count=1",
      "--format=%H",
      "--text",
      "--no-textconv",
      "--no-ext-diff",
      "-G^version https://git-lfs\\.github\\.com/spec/v1",
      commit,
      "--not",
      remote === undefined ? "--remotes" : `--remotes=${remote}`,
    ]);
    if (pointers.exitCode === 0 && pointers.stdout.trim() === "") return;
    return yield* refuse(
      "These commits have Git LFS files, and Git LFS isn't installed on this computer, so the files can't be uploaded. Install it, then push again.",
    );
  }
  if (remote === undefined) {
    return yield* refuse("Could not tell which remote to upload Git LFS files to.");
  }

  const setting = new Map<string, string>();
  const configured = yield* run([
    "config",
    "--null",
    "--get-regexp",
    "^(lfs\\.(push)?url|lfs\\.allowincompletepush|remote\\..*\\.lfs(push)?url)$",
  ]);
  for (const record of configured.stdout.split("\0")) {
    const end = record.indexOf("\n");
    if (end !== -1) setting.set(record.slice(0, end), record.slice(end + 1));
  }
  const remoteUrl =
    (yield* run(["remote", "get-url", "--push", "--", remote])).stdout.trim() || remote;
  let address =
    setting.get("lfs.pushurl") ??
    setting.get("lfs.url") ??
    setting.get(`remote.${remote}.lfspushurl`) ??
    setting.get(`remote.${remote}.lfsurl`);
  if (address === undefined) {
    // Git LFS reads the file from the work tree, else from the index, else from HEAD.
    let text = yield* fileSystem
      .readFileString(path.join(input.worktreeRoot ?? push.cwd, LFS_CONFIG_FILE))
      .pipe(Effect.orElseSucceed(() => undefined));
    for (const revision of [":", "HEAD:"]) {
      if (text !== undefined) break;
      const shown = yield* run(["show", `${revision}${LFS_CONFIG_FILE}`]);
      if (shown.exitCode === 0) text = shown.stdout;
    }
    const named = new Map(parseGitConfig(text ?? "").entries.map(({ key, value }) => [key, value]));
    const fromProject =
      named.get("lfs.pushurl") ?? named.get("lfs.url") ?? named.get(`remote.${remote}.lfsurl`);
    if (fromProject) {
      if (!isRemotesLfsAddress(fromProject, remoteUrl)) {
        return yield* refuse(
          `This project's ${LFS_CONFIG_FILE} sends Git LFS files to ${fromProject}, which isn't the repository of ${remote}. Agents can change that file. If the address is right, run "git config lfs.url ${fromProject}" in the project, then push again.`,
        );
      }
    }
    address = fromProject || defaultAddress(remoteUrl);
  }

  yield* run(
    [
      "-c",
      `lfs.pushurl=${address}`,
      "-c",
      `lfs.allowincompletepush=${setting.get("lfs.allowincompletepush") ?? "false"}`,
      "lfs",
      "pre-push",
      remote,
      remoteUrl,
    ],
    {
      // No remote commit named: Git LFS then leaves out what its remote-tracking refs already have.
      stdin: `${source} ${commit} ${target} ${"0".repeat(commit.length)}\n`,
      // An upload takes as long as its files, as the push does.
      timeoutMs: null,
      allowNonZeroExit: false,
      ...(push.progress === undefined ? {} : { progress: push.progress }),
    },
  ).pipe(
    Effect.mapError((cause) =>
      refuse(
        'Could not upload this push\'s Git LFS files. Run "git lfs push" in the project to see why.',
        cause,
      ),
    ),
  );
});
