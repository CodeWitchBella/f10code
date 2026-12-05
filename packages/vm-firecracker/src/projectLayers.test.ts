// @effect-diagnostics nodeBuiltinImport:off - gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { makeProjectLayers } from "./projectLayers.ts";
import { runGit } from "./VmProxy.testkit.ts";
import { VM_GIT_REMOTE_URL } from "./gitRoute.ts";
import { shortHash } from "./VmRuntime.ts";

const HOST_PATH = process.env.PATH ?? "/usr/bin:/bin";
const onPath = (name: string) =>
  HOST_PATH.split(":")
    .map((directory) => NodePath.join(directory, name))
    .find((file) => {
      try {
        NodeFS.accessSync(file, NodeFS.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
const gitPath = onPath("git");
const mksquashfsPath = onPath("mksquashfs");
const hasSquashfsTools =
  gitPath !== undefined && mksquashfsPath !== undefined && !!onPath("unsquashfs");

const DAY = Duration.toMillis(Duration.days(1));
const layerName = (builtAt: number, suffix: string) =>
  `${String(builtAt).padStart(13, "0")}-${suffix}.sqfs`;

const inodeOf = (file: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.stat(file)),
    Effect.map((info) => ({
      ino: Option.getOrUndefined(info.ino),
      links: Option.getOrUndefined(info.nlink),
    })),
  );

describe("project layers", () => {
  it.effect(
    "a new disk links its project's newest fresh layer; sweeps keep only linked or reusable layers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-layers-" });
        const directory = path.join(baseDir, "layers");
        const gitDirectory = "/projects/app/.git";
        const store = path.join(directory, shortHash(gitDirectory));
        const threads = path.join(baseDir, "threads");
        yield* fs.makeDirectory(store, { recursive: true });
        yield* fs.makeDirectory(threads);
        yield* TestClock.adjust(Duration.days(30));
        const now = 30 * DAY;
        const stale = layerName(now - 8 * DAY, "aaaaaa");
        const older = layerName(now - 3 * DAY, "bbbbbb");
        const pinned = layerName(now - 2 * DAY, "cccccc");
        const newest = layerName(now - DAY, "dddddd");
        for (const name of [stale, older, pinned, newest]) {
          yield* fs.writeFileString(path.join(store, name), name);
        }
        // A thread made over an older layer keeps it, newest or not.
        const pinnedLink = path.join(threads, "old-thread.sqfs");
        yield* fs.link(path.join(store, pinned), pinnedLink);
        const abandoned = path.join(store, ".build-abandoned");
        const building = path.join(store, ".build-running");
        yield* fs.makeDirectory(abandoned);
        yield* fs.makeDirectory(building);
        // Seconds, as Node's utimes takes them.
        const twoHoursAgo = (now - 2 * 3_600_000) / 1000;
        const aMinuteAgo = (now - 60_000) / 1000;
        yield* fs.utimes(abandoned, twoHoursAgo, twoHoursAgo);
        yield* fs.utimes(building, aMinuteAgo, aMinuteAgo);

        const layers = yield* makeProjectLayers({ directory, searchPath: HOST_PATH });
        // Building would fail with these: a fresh layer must be linked without one.
        const tools = { git: path.join(baseDir, "no-git"), mksquashfs: path.join(baseDir, "no") };
        const target = path.join(threads, "new-thread.sqfs");
        yield* fs.writeFileString(target, "left by a creation that never finished");
        yield* layers.link({ repository: { gitDirectory, branch: "main" }, target, tools });

        assert.deepEqual(yield* inodeOf(target), {
          ino: (yield* inodeOf(path.join(store, newest))).ino,
          links: 2n,
        });
        assert.sameMembers(yield* fs.readDirectory(store), [pinned, newest, ".build-running"]);

        yield* fs.remove(pinnedLink);
        yield* layers.sweep;
        assert.sameMembers(yield* fs.readDirectory(store), [newest, ".build-running"]);

        // Once the newest is stale, a new disk gets a new layer; the old one stays while linked.
        yield* TestClock.adjust(Duration.days(7));
        const failed = yield* layers
          .link({
            repository: { gitDirectory, branch: "main" },
            target: path.join(threads, "later-thread.sqfs"),
            tools,
          })
          .pipe(Effect.flip);
        assert.equal(failed.step, "init");
        yield* layers.sweep;
        assert.include(yield* fs.readDirectory(store), newest);
        yield* fs.remove(target);
        yield* layers.sweep;
        assert.notInclude(yield* fs.readDirectory(store), newest);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasSquashfsTools)(
    "builds one layer of only what the git route serves, shared by concurrent new disks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-layer-build-" });
        const hostEnv = { PATH: HOST_PATH, HOME: baseDir, GIT_CONFIG_NOSYSTEM: "1" };
        const project = path.join(baseDir, "project");
        const git = (args: ReadonlyArray<string>) =>
          runGit(
            baseDir,
            ["-c", "user.name=host", "-c", "user.email=host@example.com", "-C", project, ...args],
            hostEnv,
          ).pipe(
            Effect.tap((result) =>
              Effect.sync(() => assert.equal(result.exitCode, 0, result.stderr)),
            ),
            Effect.map((result) => result.stdout.trim()),
          );
        yield* fs.makeDirectory(project);
        yield* git(["init", "-q", "-b", "main"]);
        yield* fs.writeFileString(path.join(project, "README.md"), "shared\n");
        yield* git(["add", "README.md"]);
        yield* git(["commit", "-q", "-m", "init"]);
        yield* git(["switch", "-q", "-c", "t3/vm"]);
        yield* git(["commit", "-q", "--allow-empty", "-m", "thread"]);
        const threadHead = yield* git(["rev-parse", "HEAD"]);
        // Reachable only from refs the route hides: a checkpoint and a tag.
        const hidden: Array<string> = [];
        for (const ref of ["refs/t3/checkpoints/one", "refs/tags/v1"]) {
          yield* fs.writeFileString(path.join(project, "secret.txt"), `${ref}\n`);
          yield* git(["add", "secret.txt"]);
          const tree = yield* git(["write-tree"]);
          const commit = yield* git(["commit-tree", tree, "-m", "hidden"]);
          yield* git(["update-ref", ref, commit]);
          hidden.push(commit);
          yield* git(["rm", "-q", "--cached", "secret.txt"]);
        }
        yield* fs.remove(path.join(project, "secret.txt"));

        const directory = path.join(baseDir, "layers");
        const layers = yield* makeProjectLayers({ directory, searchPath: HOST_PATH });
        const tools = { git: gitPath ?? "git", mksquashfs: mksquashfsPath ?? "mksquashfs" };
        const repository = { gitDirectory: path.join(project, ".git"), branch: "t3/vm" };
        const targets = ["one.sqfs", "two.sqfs"].map((name) => path.join(baseDir, name));
        yield* Effect.forEach(targets, (target) => layers.link({ repository, target, tools }), {
          concurrency: "unbounded",
        });
        const store = path.join(directory, shortHash(repository.gitDirectory));
        const built = (yield* fs.readDirectory(store)).filter((name) => name.endsWith(".sqfs"));
        assert.lengthOf(built, 1);
        const layer = path.join(store, built[0] ?? "");
        for (const target of targets) {
          assert.deepEqual(yield* inodeOf(target), { ...(yield* inodeOf(layer)), links: 3n });
        }

        // What a guest sees: owned by its `agent`, detached at its branch, nothing hidden.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const listing = yield* spawner.string(ChildProcess.make("unsquashfs", ["-lln", layer]));
        const entries = listing.split("\n").filter((line) => line.includes("squashfs-root"));
        assert.isAbove(entries.length, 3);
        assert.isTrue(
          entries.every((line) => line.split(/\s+/u)[1] === "1000/1000"),
          listing,
        );
        const extracted = path.join(baseDir, "extracted");
        yield* spawner.exitCode(ChildProcess.make("unsquashfs", ["-q", "-d", extracted, layer]));
        const inLayer = (args: ReadonlyArray<string>) =>
          runGit(extracted, ["-c", `safe.directory=${extracted}`, ...args], hostEnv);
        assert.equal((yield* inLayer(["rev-parse", "HEAD"])).stdout.trim(), threadHead);
        assert.notEqual((yield* inLayer(["symbolic-ref", "-q", "HEAD"])).exitCode, 0);
        assert.equal((yield* inLayer(["for-each-ref", "refs/heads", "refs/tags"])).stdout, "");
        assert.equal(
          (yield* inLayer(["config", "remote.origin.url"])).stdout.trim(),
          VM_GIT_REMOTE_URL,
        );
        assert.equal(yield* fs.readFileString(path.join(extracted, "README.md")), "shared\n");
        for (const commit of hidden) {
          assert.notEqual((yield* inLayer(["cat-file", "-e", commit])).exitCode, 0);
        }
        const namesHost = yield* spawner.exitCode(
          ChildProcess.make("grep", ["-rqF", project, extracted]),
        );
        assert.equal(namesHost, 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
