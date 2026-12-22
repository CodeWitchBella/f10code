// oxlint-disable effecttsgo/node-builtin-import -- a real Git LFS client needs a plain local server
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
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
        ChildProcess.make("sh", ["-c", "git commit -q --allow-empty -m tool"], { cwd: project }),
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
      const check = Effect.fnUntraced(function* (refused: boolean, setup: string, cwd = project) {
        yield* shell(project, `cp ../saved .git/config; rm -f .git/config.worktree; ${setup}`);
        const result = yield* Effect.exit(
          git.execute({ operation: "test", cwd, args: ["rev-parse", "HEAD"] }),
        );
        const isRefused = result._tag === "Failure" && String(result.cause).includes("Agents can");
        if (isRefused !== refused || (!refused && result._tag === "Failure")) wrong.push(setup);
      });

      for (const setup of [
        "git config include.path ../.gitconfig",
        `git config include.path '${project}/team/git.inc'`,
        "git config includeIf.onbranch:never.path ../.gitconfig",
        // Not there yet, and through a link outside that leads back in.
        `ln -sfn '${project}' ../outside/link; git config include.path '${outside}/link/later'`,
        `printf '[include]\\npath = ../project/x' > ../outside/nested; git config include.path '${outside}/nested'`,
        "git config extensions.worktreeConfig true; git config --worktree include.path ../.gitconfig",
        "git config filter.own.clean './clean.sh %f'",
        "git config filter.own.process 'node tools/filter.js'",
        `git config core.sshCommand 'ssh -F ${project}/ssh.conf'`,
        "git config credential.helper '!./helper'",
        `git config diff.own.textconv "sh -c 'cd / && ${project}/show'"`,
        "git config gpg.program .venv/bin/gpg",
        `git config merge.own.driver '"$(git rev-parse --show-toplevel)/merge" %A'`,
      ]) {
        yield* check(true, setup);
      }
      for (const setup of [
        "true",
        `git config include.path '${outside}/config'`,
        "git config filter.lfs.process 'git-lfs filter-process'; git config filter.lfs.clean 'git-lfs clean -- %f'",
        "git config filter.own.clean 'sed s/a/b/'",
        `git config core.sshCommand 'ssh -i ${outside}/key -o IdentitiesOnly=yes'`,
        "git config credential.helper store",
        "git config credential.https://example.invalid.helper '!/usr/bin/gh auth git-credential'",
        // F10 Code starts none of these.
        "git config alias.x '!./x.sh'; git config core.editor ./edit; git config core.pager ./page",
      ]) {
        yield* check(false, setup);
      }
      // Another worktree is a work tree of the same project, and its config is shared.
      yield* shell(project, "git worktree add -q --detach ../linked");
      yield* check(true, `git config include.path '${root}/linked/.gitconfig'`);
      yield* check(true, "git config include.path ../.gitconfig", `${root}/linked`);
      yield* check(false, "true", `${root}/linked`);
      // A pushed folder that is itself a repository, with a config of its own.
      yield* check(true, "git init -q --bare nested; mkdir -p nested/a", `${project}/nested/a`);
      assert.deepEqual(wrong, []);

      // A file that changes in place is read again.
      yield* check(false, `git config include.path '${outside}/config'`);
      yield* fs.writeFileString(`${outside}/config`, "[include]\npath = ../project/x\n");
      assert.include(
        String(yield* Effect.exit(git.statusDetailsLocal(project))),
        "Agents can change it",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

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

      yield* shell(project, `git config lfs.url ${url}`);
      yield* git.pushCurrentBranch(project, "main");
      assert.equal((yield* remoteHead).trim(), "large");
      assert.deepEqual([...stored.values()], ["large"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
