import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";

import { run } from "./shell.ts";
import { runPromise } from "./t3.ts";

const ORIGIN = "git@gitlab.scenario.invalid:scenario/demo.git";

/**
 * For the project's `files`: the server reads which repository a project is when it adds it, and
 * joins projects on two machines by that.
 */
export const SSH_ORIGIN = { ".git/config": `[remote "origin"]\n\turl = ${ORIGIN}\n` };

/**
 * Makes the `origin` of a project made with `SSH_ORIGIN` reachable, for a scenario whose draft or VM needs the
 * remote's branches: a repository beside it, served through `core.sshCommand`. `branch` is the
 * remote's only and default branch, with the project's commits.
 */
export async function addSshRemote(project: string, branch = "main") {
  const upstream = `${project}-upstream.git`;
  const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
  await git("init", "--bare", "--quiet", `--initial-branch=${branch}`, upstream);
  await git("push", "--quiet", upstream, `HEAD:refs/heads/${branch}`);
  const localSsh = writeFakeCli({
    directory: `${project}/../bin`,
    name: "local-git-ssh",
    source: `const { spawnSync } = await import("node:child_process");
      const result = spawnSync("git-upload-pack", [${JSON.stringify(upstream)}], { stdio: "inherit" });
      process.exit(result.status ?? 1);`,
  });
  await git("config", "ssh.variant", "simple");
  await git("config", "core.sshCommand", JSON.stringify(localSsh));
  await git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
}
