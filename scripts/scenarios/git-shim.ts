import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { SCENARIO_GIT } from "./start-app.ts";
import { runPromise } from "./t3.ts";

/**
 * Puts a `git` in front of the server's own until it is disposed, for a scenario that must act
 * while the server runs Git: Git on the host starts no hooks. `source` is the body of a module that
 * has `args` and `git(args)`, which runs the real Git and returns its exit code; it ends with
 * `process.exit`, or the command runs unchanged after it. A commit is preceded by a `--dry-run`.
 */
export function shimGit(source: string): AsyncDisposable {
  const shim = writeFakeCli({
    directory: `${T3_HOME}/bin`,
    name: SCENARIO_GIT,
    source: `
      import { spawnSync } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { delimiter, dirname } from "node:path";
      import { fileURLToPath } from "node:url";
      const own = dirname(fileURLToPath(import.meta.url));
      const env = {
        ...process.env,
        PATH: process.env.PATH.split(delimiter).filter((entry) => entry !== own).join(delimiter),
      };
      const args = process.argv.slice(2);
      const git = (args) => spawnSync("git", args, { stdio: "inherit", env }).status ?? 1;
      ${source}
      process.exit(git(args));
    `,
  });
  return {
    [Symbol.asyncDispose]: () =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(shim, { force: true }))),
  };
}
