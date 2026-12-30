// oxlint-disable effecttsgo/node-builtin-import -- a real Git LFS client needs a plain local server
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type { HostGitRefusal } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isRemotesLfsAddress } from "../vcs/lfsUpload.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";

// The server's spawner over Node's, as server.ts builds it.
const layer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-host-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A shell of the user's own: what it starts keeps their hooks. */
const shell = (cwd: string, script: string) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) => spawner.string(ChildProcess.make("sh", ["-ec", script], { cwd }))),
    Effect.provide(Layer.fresh(NodeServices.layer)),
  );

const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-git-" }));
  yield* shell(
    root,
    `git init -q --bare up.git
     git init -q -b main project
     cd project
     git config user.name Test
     git config user.email test@example.invalid
     git config commit.gpgSign false
     git remote add origin ../up.git
     echo one > a.txt
     git add .
     git commit -qm one
     git push -q -u origin main`,
  );
  return { fs, root, project: `${root}/project` };
});

const EVENTS = [
  "pre-commit",
  "commit-msg",
  "post-commit",
  "post-checkout",
  "post-merge",
  "pre-push",
  "reference-transaction",
  "post-index-change",
];

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Git on the host", () => {
  it.live.each([
    { kind: "hook files", dir: ".git/hooks", config: "" },
    { kind: "a hooks folder in the project", dir: ".husky/_", config: "core.hooksPath .husky/_" },
    { kind: "hooks in the config", dir: undefined, config: "" },
  ])("no Git the server starts runs $kind", ({ dir, config }) =>
    Effect.gen(function* () {
      const { fs, root, project } = yield* makeRepository;
      const ran = `${root}/ran`;
      yield* shell(
        project,
        dir === undefined
          ? EVENTS.map(
              (event) =>
                `git config --add hook.mine.event ${event}; git config hook.mine.command 'echo ran >> ${ran}'`,
            ).join("\n")
          : `mkdir -p ${dir}
           for event in ${EVENTS.join(" ")}; do
             printf '#!/bin/sh\\necho %s >> ${ran}\\n' $event > ${dir}/$event
             chmod +x ${dir}/$event
           done
           ${config === "" ? "" : `git config ${config}`}`,
      );
      // Git asks fsmonitor for changes, and runs the hooks of a remote on this computer.
      yield* shell(
        project,
        `printf '#!/bin/sh\\necho %s >> ${ran}\\n' other > ../other
         chmod +x ../other
         git config core.fsmonitor '${root}/other'
         for event in pre-receive update post-receive; do cp ../other ../up.git/hooks/$event; done`,
      );
      // The hooks do work: Git 2.54 brought those in the config.
      yield* shell(project, `git commit -q --allow-empty -m "in the user's terminal"`);
      const works = yield* fs.exists(ran);
      if (dir !== undefined) assert.isTrue(works);
      yield* fs.remove(ran, { force: true });

      const git = yield* GitVcsDriver.GitVcsDriver;
      const execute = (...args: ReadonlyArray<string>) =>
        git.execute({ operation: "test", cwd: project, args });
      yield* fs.writeFileString(`${project}/a.txt`, "two\n");
      yield* git.statusDetails(project);
      yield* execute("add", ".");
      yield* git.commit(project, "in the app", "");
      yield* git.createWorktree({
        cwd: project,
        refName: "main",
        newRefName: "side",
        path: `${root}/side`,
      });
      yield* execute("merge", "--no-ff", "--no-edit", "HEAD~1", "side");
      yield* git.pushCurrentBranch(project, "main");
      yield* git.fetchRemote({ cwd: project, remoteName: "origin" });
      // Any other tool that starts Git by itself, as gh and package managers do.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.string(
        ChildProcess.make("sh", ["-c", "git commit -q --allow-empty -m tool"], {
          cwd: project,
          // As below a `git -c`; it beats the config F10 Code adds.
          env: { GIT_CONFIG_PARAMETERS: "'core.hooksPath'='.git/hooks'" },
          extendEnv: true,
        }),
      );
      assert.match(yield* shell(project, "git log -1 --format=%s"), /^tool/u);

      assert.isFalse(yield* fs.exists(ran), "a hook ran");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("Git doesn't start where its config comes from the project's files", () =>
    Effect.gen(function* () {
      const { fs, root, project } = yield* makeRepository;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const outside = `${root}/outside`;
      yield* shell(
        root,
        `mkdir outside; echo '[x]' > outside/config; cp project/.git/config saved`,
      );
      const wrong: Array<string> = [];
      const check = Effect.fnUntraced(function* (
        reason: HostGitRefusal["reason"] | undefined,
        setup: string,
        cwd = project,
        args: ReadonlyArray<string> = ["rev-parse", "HEAD"],
      ) {
        yield* shell(project, `cp ../saved .git/config; rm -f .git/config.worktree; ${setup}`);
        const result = yield* Effect.result(git.execute({ operation: "test", cwd, args }));
        const got =
          result._tag === "Failure" ? (result.failure.refusal?.reason ?? "failed") : undefined;
        if (got !== reason) wrong.push(`${setup}: ${got}`);
      });

      yield* check(undefined, "true");
      yield* check(undefined, `git config include.path '${outside}/config'`);
      for (const setup of [
        "git config include.path ../.gitconfig",
        `git config include.path '${project}/team/git.inc'`,
        "git config includeIf.onbranch:never.path ../.gitconfig",
        // Not there yet, and through a link outside that leads back in.
        `ln -sfn '${project}' ../outside/link; git config include.path '${outside}/link/later'`,
        `printf '[include]\\npath = ../project/x' > ../outside/nested; git config include.path '${outside}/nested'`,
        "git config extensions.worktreeConfig true; git config --worktree include.path ../.gitconfig",
      ]) {
        yield* check("includes-project-file", setup);
      }
      // Git finds the repository from the real folder, and by `-C` and `--git-dir`.
      const filter = "git config filter.own.clean ./clean.sh";
      yield* check(
        "command-in-project",
        `${filter}; mkdir -p sub; ln -sfn project/sub ../in`,
        `${root}/in`,
      );
      yield* check("command-in-project", filter, root, [
        "-C",
        "in",
        "-C",
        "..",
        "rev-parse",
        "HEAD",
      ]);
      yield* check("command-in-project", filter, root, [
        "--git-dir=project/.git",
        "rev-parse",
        "HEAD",
      ]);
      // Another worktree is a work tree of the same project, and its config is shared.
      yield* shell(project, "git worktree add -q --detach ../linked");
      yield* check("includes-project-file", `git config include.path '${root}/linked/.gitconfig'`);
      yield* check(
        "includes-project-file",
        "git config include.path ../.gitconfig",
        `${root}/linked`,
      );
      yield* check(undefined, "true", `${root}/linked`);
      // A pushed folder that is itself a repository, with a config of its own.
      yield* check(
        "repository-in-project",
        "git init -q --bare nested; mkdir -p nested/a",
        `${project}/nested/a`,
      );
      // A push starts Git in a remote on this computer, with that repository's config.
      yield* shell(root, "git -C up.git config filter.x.clean ./x");
      yield* shell(project, "cp ../saved .git/config; git commit -q --allow-empty -m two");
      const push = yield* Effect.result(git.pushCurrentBranch(project, "main"));
      const pushed = push._tag === "Failure" ? push.failure.refusal?.reason : undefined;
      if (pushed !== "command-in-project") wrong.push(`push: ${pushed}`);
      assert.deepEqual(wrong, []);

      // The tools that start Git in the folder they run in are held to the same.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const start = (name: string) =>
        spawner.string(ChildProcess.make(`${outside}/${name}`, [], { cwd: project }));
      yield* shell(
        outside,
        `for name in gh glab jj az; do printf '#!/bin/sh\\necho "$PYTHONSAFEPATH"' > $name; done
         printf '#!/bin/sh\\necho git version 2.30.9' > git
         chmod +x *`,
      );
      assert.equal(yield* start("gh"), "1\n");
      yield* shell(project, filter);
      for (const name of ["gh", "glab", "jj", "az"]) {
        assert.include(
          String(yield* Effect.exit(start(name))),
          "sets filter.own.clean to a program",
        );
      }
      yield* shell(project, "cp ../saved .git/config");
      assert.include(String(yield* Effect.exit(start("git"))), "needs Git 2.31 or newer");

      // A file that changes in place is read again.
      yield* check(undefined, `git config include.path '${outside}/config'`);
      yield* fs.writeFileString(`${outside}/config`, "[include]\npath = ../project/x\n");
      assert.include(
        String(yield* Effect.exit(git.statusDetailsLocal(project))),
        "Agents can change it",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("no program in the project stands in for Git's own", () =>
    Effect.gen(function* () {
      const { fs, root, project } = yield* makeRepository;
      yield* shell(
        project,
        `mkdir bin
         for name in git git-lfs ssh; do
           printf '#!/bin/sh\\necho %s >> ${root}/ran\\n' $name > bin/$name
           chmod +x bin/$name
         done
         echo '*.txt filter=lfs' > .gitattributes
         echo two > a.txt
         git config filter.lfs.clean 'git lfs clean -- %f'
         git config remote.origin.url ssh://example.invalid/app.git
         printf '#!/bin/sh\\necho "$PATH,$PYTHONPATH"' > ../gh
         chmod +x ../gh`,
      );
      const { PATH = "", ...environment } = yield* HostProcess.Environment;
      const env = {
        ...environment,
        PATH: `${project}/bin:bin::${PATH}`,
        PYTHONPATH: "/nonexistent:",
        // Without a server to ask, ssh fails at once.
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ProxyCommand=false",
      };
      const git = yield* GitVcsDriver.GitVcsDriver;
      const run = (...args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "test", cwd: project, args, allowNonZeroExit: true })
          .pipe(Effect.provideService(HostProcess.Environment, env));
      assert.equal((yield* run("rev-parse", "--is-inside-work-tree")).stdout, "true\n");
      yield* run("status", "--porcelain");
      assert.notEqual((yield* run("fetch")).exitCode, 0);
      assert.isFalse(yield* fs.exists(`${root}/ran`), "a project's program ran");

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(`${root}/gh`, [], { cwd: project, env, extendEnv: true }),
      );
      assert.equal(seen, `${PATH.split(":").filter(Boolean).join(":")},/nonexistent\n`);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a merge driver or diff command from the project stops only what needs it", () =>
    Effect.gen(function* () {
      const { fs, root, project } = yield* makeRepository;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const { checkpoints } = yield* GitVcsDriver.makeVcsDriverShape();
      const execute = (...args: ReadonlyArray<string>) =>
        git.execute({ operation: "test", cwd: project, args });
      /** The setting a refused step names. */
      const blockedBy = (...args: ReadonlyArray<string>) =>
        Effect.result(execute(...args)).pipe(
          Effect.map((result) =>
            result._tag === "Failure" && result.failure.refusal?.reason === "command-blocked"
              ? result.failure.refusal.setting
              : result._tag,
          ),
        );
      yield* shell(
        project,
        `echo '*.txt merge=100%Own diff=own' > .gitattributes
         echo b > b.txt
         git add .
         git commit -qm attributes
         git push -q
         git switch -qc side
         echo side > a.txt
         git commit -qam side
         git switch -q main
         git config merge.100%Own.driver 'touch ${root}/ran; ./driver %A'
         git config merge.autoStash true
         git config pull.rebase false`,
      );
      yield* fs.writeFileString(`${project}/a.txt`, "in the app\n");
      yield* git.statusDetails(project);
      yield* execute("add", ".");
      yield* git.commit(project, "in the app", "");
      yield* git.pushCurrentBranch(project, "main");
      yield* git.fetchRemote({ cwd: project, remoteName: "origin" });

      for (const args of [
        ["merge", "--no-edit", "side"],
        ["rebase", "side"],
      ]) {
        assert.equal(yield* blockedBy(...args), "merge.100%Own.driver");
        yield* shell(project, "git rebase --abort 2>/dev/null || true");
        assert.equal(yield* shell(project, "git status --porcelain; cat a.txt"), "in the app\n");
      }

      // An edit put away for a pull could only come back through the driver.
      yield* shell(
        root,
        `git clone -q up.git other
         cd other
         echo theirs > a.txt
         git -c user.name=O -c user.email=o@example.invalid commit -qam theirs
         git push -q`,
      );
      yield* fs.writeFileString(`${project}/a.txt`, "being edited\n");
      assert.equal((yield* Effect.result(git.pullCurrentBranch(project)))._tag, "Failure");
      assert.equal(yield* shell(project, "cat a.txt; git stash list"), "being edited\n");
      yield* shell(project, "git checkout -q a.txt");
      yield* fs.writeFileString(`${project}/b.txt`, "being edited\n");
      yield* git.pullCurrentBranch(project);
      assert.equal(yield* shell(project, "cat a.txt b.txt"), "theirs\nbeing edited\n");
      yield* shell(project, "git checkout -q b.txt");

      // Who changed what in a turn is found by merging again.
      const [fromCheckpointRef, toCheckpointRef] = ["0", "1"].map((turn) =>
        CheckpointRef.make(`refs/t3/checkpoints/test/${turn}`),
      ) as [CheckpointRef, CheckpointRef];
      yield* checkpoints.captureCheckpoint({ cwd: project, checkpointRef: fromCheckpointRef });
      yield* shell(
        project,
        `git -c merge.100%Own.driver=false merge -q side >/dev/null || true
         echo both > a.txt
         git commit -qam merged`,
      );
      yield* checkpoints.captureCheckpoint({
        cwd: project,
        checkpointRef: toCheckpointRef,
        previousCheckpointRef: fromCheckpointRef,
      });
      // Neither the blocked driver nor one F10 Code accepts is started for that.
      for (const setup of [
        "true",
        `git config merge.100%Own.driver "$(command -v touch) ${root}/ran"`,
      ]) {
        yield* shell(project, setup);
        assert.deepEqual(
          yield* checkpoints.listAuthoredPaths({
            cwd: project,
            fromCheckpointRef,
            toCheckpointRef,
          }),
          new Set(["a.txt"]),
        );
      }
      assert.isFalse(yield* fs.exists(`${root}/ran`), "a merge driver ran");

      yield* fs.writeFileString(`${project}/a.txt`, "changed\n");
      for (const key of ["diff.own.textconv", "diff.own.command", "diff.external"]) {
        yield* shell(project, `git config ${key} 'touch ${root}/ran; ./driver'`);
        assert.equal(yield* blockedBy("diff"), key);
        yield* execute("diff", "--no-ext-diff", "--no-textconv");
        yield* shell(project, `git config --unset ${key}`);
      }
      assert.isFalse(yield* fs.exists(`${root}/ran`), "a blocked command ran");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a new worktree fetches only submodules the project has, and starts none's command", () =>
    Effect.gen(function* () {
      const { fs, root, project } = yield* makeRepository;
      yield* shell(
        project,
        `for name in known skipped unknown a=b; do
           git -c protocol.file.allow=always submodule --quiet add ../up.git $name
         done
         git commit -qm submodules
         git config --unset submodule.unknown.url
         git config submodule.known.update '!touch ${root}/ran'
         git config submodule.a=b.update '!touch ${root}/ran'
         git config submodule.skipped.update none`,
      );
      const git = yield* GitVcsDriver.GitVcsDriver;
      const path = `${root}/side`;
      yield* git.createWorktree({ cwd: project, refName: "main", newRefName: "side", path }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...(yield* HostProcess.Environment),
          GIT_ALLOW_PROTOCOL: "file",
        }),
      );
      const has = (name: string) => fs.exists(`${path}/${name}/a.txt`);
      assert.deepEqual(
        yield* Effect.all([
          has("known"),
          has("a=b"),
          has("skipped"),
          has("unknown"),
          fs.exists(`${root}/ran`),
        ]),
        [true, true, false, false, false],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it("takes a Git LFS address from the project only for the remote's own repository", () => {
    const https = "https://example.invalid/me/app.git";
    const ssh = "git@example.invalid:me/app.git";
    for (const [address, remote, expected] of [
      [`${https}/info/lfs`, https, true],
      ["https://example.invalid/me/app", https, true],
      [`${https}/info/lfs`, ssh, true],
      ["ssh://git@example.invalid/me/app.git", ssh, true],
      ["http://example.invalid/me/app.git/info/lfs", https, false],
      ["https://example.invalid:8443/me/app.git/info/lfs", https, false],
      ["https://example.invalid:8443/me/app.git/info/lfs", ssh, false],
      ["https://example.invalid/evil/app.git/info/lfs", https, false],
      ["https://other.invalid/me/app.git/info/lfs", https, false],
      ["https://example.invalid/me/app.git/info/lfs?x", https, false],
      ["/srv/lfs", https, false],
    ] as const) {
      assert.equal(isRemotesLfsAddress(address, remote), expected, `${address} for ${remote}`);
    }
  });

  /** As much of a Git LFS server as an upload needs. */
  const lfsServer = Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly stored: Map<string, string> }>((resume) => {
      const stored = new Map<string, string>();
      const server = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += String(chunk)));
        request.on("end", () => {
          if (request.method === "PUT") {
            stored.set(request.url!.slice(1), body);
            return response.end();
          }
          if (request.url!.startsWith("/broken")) return response.writeHead(403).end("{}");
          response.setHeader("content-type", "application/vnd.git-lfs+json");
          if (!request.url!.endsWith("/objects/batch")) return response.writeHead(404).end("{}");
          const { objects } = JSON.parse(body) as {
            objects: ReadonlyArray<{ oid: string; size: number }>;
          };
          response.end(
            JSON.stringify({
              transfer: "basic",
              objects: objects.map((object) => ({
                ...object,
                actions: { upload: { href: `http://${request.headers.host}/${object.oid}` } },
              })),
            }),
          );
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        resume(Effect.succeed({ url: `http://127.0.0.1:${port}/lfs`, stored, server } as never));
      });
    }),
    (made) =>
      Effect.sync(() => void (made as unknown as { server: NodeHttp.Server }).server.close()),
  );

  it.live("a push uploads Git LFS files, and only to a server the user chose", (context) =>
    Effect.gen(function* () {
      const { root, project } = yield* makeRepository;
      if ((yield* shell(root, "git lfs version || true")) === "") return context.skip();
      const { url, stored } = yield* lfsServer;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const remoteHead = shell(root, "git -C up.git log -1 --format=%s main");
      yield* shell(
        project,
        `git lfs install --local --skip-repo
       git lfs track '*.bin'
       git config -f .lfsconfig lfs.url ${url}
       printf large > large.bin
       git add .
       git commit -qm large`,
      );

      // An agent can write .lfsconfig, and the upload carries the user's credentials.
      const refused = String(yield* Effect.exit(git.pushCurrentBranch(project, "main")));
      assert.include(refused, `git config lfs.url ${url}`);
      assert.equal((yield* remoteHead).trim(), "one");
      assert.equal(stored.size, 0);

      // A push without its files would leave the remote with pointers to nothing.
      const { PATH = "", ...environment } = yield* HostProcess.Environment;
      yield* shell(root, `mkdir bin; ln -s "$(command -v git)" bin/git`);
      const failed: Array<string> = [];
      for (const [lfsUrl, path] of [
        [new URL("/broken", url).href, PATH],
        [url, `${root}/bin`],
      ] as const) {
        yield* shell(project, `git config lfs.url ${lfsUrl}`);
        const push = Effect.exit(git.pushCurrentBranch(project, "main")).pipe(
          Effect.provideService(HostProcess.Environment, { ...environment, PATH: path }),
        );
        failed.push(String(yield* push));
      }
      assert.include(failed[0], "Could not upload this push's Git LFS files.");
      assert.include(failed[1], "Git LFS isn't installed on this computer");
      assert.equal((yield* remoteHead).trim(), "one");

      yield* shell(project, `git config lfs.url ${url}`);
      yield* git.pushCurrentBranch(project, "main");
      assert.equal((yield* remoteHead).trim(), "large");
      assert.deepEqual([...stored.values()], ["large"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
