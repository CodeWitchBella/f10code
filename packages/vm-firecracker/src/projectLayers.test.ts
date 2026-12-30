// oxlint-disable effecttsgo/node-builtin-import -- gating checks the host's squashfs tools once, before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { VmId } from "@t3tools/contracts/vm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { makeProjectLayers, type ProjectLayerSetup, ProjectLayerError } from "./projectLayers.ts";
import * as VmProxy from "./VmProxy.ts";
import { ownThread, runGit } from "./VmProxy.testkit.ts";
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
        const threeHoursAgo = (now - 3 * 3_600_000) / 1000;
        const aMinuteAgo = (now - 60_000) / 1000;
        yield* fs.utimes(abandoned, threeHoursAgo, threeHoursAgo);
        yield* fs.utimes(building, aMinuteAgo, aMinuteAgo);

        const layers = yield* makeProjectLayers({ directory, searchPath: HOST_PATH });
        // Building would fail with these: a fresh layer must be linked without one.
        const tools = { git: path.join(baseDir, "no-git"), mksquashfs: path.join(baseDir, "no") };
        const target = path.join(threads, "new-thread.sqfs");
        yield* fs.writeFileString(target, "left by a creation that never finished");
        yield* layers.link({
          repository: { gitDirectory, branch: "main", served: Effect.undefined },
          target,
          tools,
        });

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
            repository: { gitDirectory, branch: "main", served: Effect.undefined },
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
        const onOrigin = yield* git(["rev-parse", "HEAD"]);
        yield* git(["remote", "add", "origin", path.join(baseDir, "offline.git")]);
        yield* git(["update-ref", "refs/remotes/origin/main", onOrigin]);
        // Reachable only from refs the route hides: a checkpoint, a tag and the user's branch.
        const hidden: Array<string> = [];
        for (const ref of ["refs/t3/checkpoints/one", "refs/tags/v1", "refs/heads/mine"]) {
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
        const proxy = yield* VmProxy.make({
          thread: ownThread,
          policy: () =>
            Effect.succeed({
              allowlist: [],
              downloadHosts: [],
              credentials: [],
              providerCredential: () => Effect.undefined,
              git: {
                workspaceRoot: project,
                branch: "t3/vm",
                guestHasCommit: () => Effect.succeed(false),
              },
              mcp: () => Effect.undefined,
            }),
          hostEnv,
        });
        const repository = (yield* proxy.repository(VmId.make("thread-layer")))!;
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

        // What a guest sees: owned by its `agent`, detached at the default branch, nothing hidden.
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
        assert.equal((yield* inLayer(["rev-parse", "HEAD"])).stdout.trim(), onOrigin);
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

  it.live.runIf(hasSquashfsTools)(
    "gives threads one setup image when everything the setup sees is equal, on any branch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-layer-setup-" });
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
          );
        const commit = Effect.fnUntraced(function* (files: Readonly<Record<string, string>>) {
          for (const [name, content] of Object.entries(files)) {
            const file = path.join(project, name);
            yield* fs.makeDirectory(path.dirname(file), { recursive: true });
            yield* fs.writeFileString(file, content);
          }
          yield* git(["add", "--all"]);
          yield* git(["commit", "-q", "--allow-empty", "-m", "change"]);
          return (yield* git(["rev-parse", "HEAD"])).stdout.trim();
        });
        yield* fs.makeDirectory(project);
        yield* git(["init", "-q", "-b", "main"]);
        const bare = yield* commit({ "README.md": "hello\n" });

        const directory = path.join(baseDir, "layers");
        const layers = yield* makeProjectLayers({ directory, searchPath: HOST_PATH });
        const tools = { git: gitPath ?? "git", mksquashfs: mksquashfsPath ?? "mksquashfs" };
        // What each setup ran, and every path in the folder it ran in.
        const runs: Array<string> = [];
        let failing = false;
        const contents: Array<string> = [];
        const setup = (image: string): ProjectLayerSetup => ({
          image,
          run: ({ workspace, scripts, output }) =>
            Effect.gen(function* () {
              const listed = yield* spawner.string(
                ChildProcess.make("unsquashfs", ["-l", "-d", "", workspace], { stderr: "ignore" }),
              );
              const files = listed.split("\n").filter((line) => line.startsWith("/"));
              if (files.includes("/.gitattributes")) {
                contents.push(
                  yield* spawner.string(
                    ChildProcess.make("unsquashfs", ["-cat", workspace, "a.lock"]),
                  ),
                );
              }
              runs.push([...scripts.map(({ script }) => script), ...files].join("|"));
              if (failing) {
                return yield* new ProjectLayerError({
                  step: "setup",
                  setupProblem: "script-failed",
                  exitCode: 2,
                  output: "no\n",
                });
              }
              yield* fs.writeFileString(output, `${image} ${runs.length}`);
            }).pipe(Effect.catchTags({ PlatformError: Effect.die })),
        });
        let thread = 0;
        const link = (input: {
          readonly start: string | undefined;
          readonly defaultBranch?: string | undefined;
          readonly settings?: { readonly copy: ReadonlyArray<string>; readonly run: string };
          readonly image?: string;
          readonly projectId?: string;
          readonly access?: string | Effect.Effect<string>;
          readonly accessChanged?: boolean;
          readonly target?: string;
          readonly existingDisk?: boolean;
        }) =>
          Effect.gen(function* () {
            thread += 1;
            const target = input.target ?? path.join(baseDir, `thread-${thread}.img`);
            yield* layers.linkSetup({
              repository: {
                gitDirectory: path.join(project, ".git"),
                branch: "t3/thread",
                served: Effect.succeed({ directory: path.join(project, ".git"), commit: bare }),
                setup: {
                  projectId: input.projectId ?? "project-1",
                  commits: Effect.succeed({
                    start: input.start,
                    defaultBranch: input.defaultBranch,
                  }),
                  ...(input.settings === undefined ? {} : { settings: input.settings }),
                  access: Effect.map(
                    Effect.isEffect(input.access)
                      ? input.access
                      : Effect.succeed(input.access ?? "npm"),
                    (key) => ({
                      key,
                      own: key === "own",
                      kept: Effect.succeed(input.accessChanged !== true),
                    }),
                  ),
                },
              },
              target,
              existingDisk: input.existingDisk ?? false,
              tools,
              setup: setup(input.image ?? "image-1"),
            });
            if (!(yield* fs.exists(target))) return undefined;
            return {
              target,
              ino: (yield* inodeOf(target)).ino,
              madeOver: (image: string) => layers.setupMadeOver({ target, image }),
            };
          });

        // Neither a committed setup nor settings: no setup VM, no image.
        assert.isUndefined(yield* link({ start: bare }));
        assert.deepEqual(runs, []);

        const settings = { copy: [], run: "apt-get install -y jq" };
        const configured = yield* link({ start: bare, settings });
        assert.deepEqual(runs, [settings.run]);
        assert.isTrue(yield* configured!.madeOver("image-1"));
        assert.isFalse(yield* configured!.madeOver("image-2"));
        // Another project on the same repository, under its own network policy.
        const other = yield* link({ start: bare, settings, projectId: "project-2" });
        assert.notEqual(other?.ino, configured?.ino);
        // Nor do threads that may reach other hosts, either way.
        const wider = { start: bare, settings, access: "npm and pypi" };
        const widerFirst = yield* link({ ...wider, accessChanged: true });
        assert.notEqual(widerFirst?.ino, configured?.ino);
        // The access changed while that one was made, so only its own thread has it.
        const widerNext = yield* link(wider);
        assert.notEqual(widerNext?.ino, widerFirst?.ino);
        assert.equal((yield* link(wider))?.ino, widerNext?.ino);
        assert.equal((yield* link({ start: bare, settings }))?.ino, configured?.ino);
        // Narrowed after it asked for the wider image: it starts over and gets the narrower one.
        const seen = ["npm and pypi"];
        const narrowed = Effect.sync(() => seen.pop() ?? "npm");
        assert.equal(
          (yield* link({ start: bare, settings, access: narrowed }))?.ino,
          configured?.ino,
        );
        assert.lengthOf(runs, 4);

        // It sees the files it names and nothing else: a link counts as not there, like a missing file.
        runs.length = 0;
        yield* fs.symlink("/etc/passwd", path.join(project, "link.lock"));
        const file = (run: string) =>
          `vmSetup:\n  copy: ["*.lock", crates/**/Cargo.toml, gone]\n  run: "${run}"\n`;
        const main = yield* commit({
          ".f10code.yaml": file("install"),
          "a.lock": "1\n",
          "crates/x/Cargo.toml": "",
          "crates/x/main.rs": "",
        });
        const defaultBranch = main;
        const shared = yield* link({ start: main });
        assert.deepEqual(runs, ["install|/a.lock|/crates|/crates/x|/crates/x/Cargo.toml"]);
        yield* git(["switch", "-q", "-c", "other"]);
        // One run for two branches that differ only in what the setup can't see.
        const unseen = yield* commit({ "crates/x/main.rs": "evil", ".gitattributes": "* ident" });
        assert.equal((yield* link({ start: unseen }))?.ino, shared?.ino);
        assert.lengthOf(runs, 1);
        const differing: Array<string> = [];
        differing.push(yield* commit({ "a.lock": "2\n" }));
        yield* fs.chmod(path.join(project, "a.lock"), 0o755);
        differing.push(yield* commit({}));
        differing.push(yield* commit({ "b.lock": "" }));
        differing.push(yield* commit({ ".f10code.yaml": file("install --all") }));
        const images = new Set([shared?.ino]);
        for (const start of differing) {
          const [one, same] = yield* Effect.all([link({ start }), link({ start })], {
            concurrency: "unbounded",
          });
          assert.equal(one?.ino, same?.ino);
          images.add(one?.ino);
        }
        assert.equal(images.size, 5);
        assert.lengthOf(runs, 5);
        // No text in one script can pass for the other's.
        const moved = yield* commit({ ".f10code.yaml": file("one\\0two") });
        const split = yield* commit({ ".f10code.yaml": file("one") });
        const joined = yield* link({ start: moved });
        const apart = yield* link({ start: split, settings: { copy: [], run: "two" } });
        assert.notEqual(joined?.ino, apart?.ino);

        // A disk whose branch is gone gets the default branch's. A new one would keep it for good, so
        // it fails, even over a link that an earlier failure left.
        const lost = { start: undefined, defaultBranch, target: shared!.target };
        assert.equal((yield* link({ ...lost, existingDisk: true }))?.ino, shared?.ino);
        const unfounded = yield* link(lost).pipe(Effect.flip);
        assert.include(unfounded.message, "can't find the thread's branch");
        // Where the default branch has no setup, or is unknown, the disk's own stays.
        for (const defaultBranch of [bare, undefined]) {
          yield* link({ ...lost, defaultBranch, existingDisk: true }).pipe(Effect.flip);
          assert.equal((yield* inodeOf(shared!.target)).ino, shared?.ino);
        }

        // Neither runs the settings alone: a new disk would keep half a setup.
        const invalid = yield* commit({ ".f10code.yaml": `${file("x")}  steps: []\n` });
        const refused = yield* link({ start: invalid, settings }).pipe(Effect.flip);
        assert.propertyVal(refused, "setupProblem", "file-invalid");
        assert.include(refused.message, "Line 4, column 3: Unknown key at vmSetup.steps.");
        yield* fs.remove(path.join(project, ".f10code.yaml"));
        yield* fs.symlink("README.md", path.join(project, ".f10code.yaml"));
        const linked = yield* link({ start: yield* commit({}) }).pipe(Effect.flip);
        assert.include(linked.message, "must be a regular file");

        // On a disk whose own branch is gone, the file is the default branch's.
        const fallback = { start: undefined, defaultBranch: invalid, existingDisk: true };
        const refusedDefault = yield* link(fallback).pipe(Effect.flip);
        assert.include(refusedDefault.message, ".f10code.yaml on the default branch:");
        // A copied .gitattributes changes no file: others could make one many times larger.
        yield* fs.remove(path.join(project, ".f10code.yaml"));
        const encoded = yield* commit({
          ".gitattributes": "* ident eol=crlf",
          "a.lock": "$Id$\n",
        });
        runs.length = 0;
        contents.length = 0;
        yield* link({ start: encoded, settings: { copy: ["a.lock", ".gitattributes"], run: "x" } });
        assert.deepEqual(runs, ["x|/.gitattributes|/a.lock"]);
        assert.deepEqual(contents, ["$Id$\n"]);
        // A few small trees that repeat each other name more files than Git can hold in memory.
        let tree = (yield* git(["rev-parse", "HEAD^{tree}"])).stdout.trim();
        for (let depth = 0; depth < 10; depth++) {
          const entries = Array.from(
            { length: 30 },
            (_, index) => `040000 tree ${tree}\tf${index}\n`,
          );
          const mktree = ChildProcess.make("git", ["-C", project, "mktree"], {
            stdin: Stream.encodeText(Stream.make(entries.join(""))),
          });
          tree = (yield* spawner.string(mktree)).trim();
        }
        const bomb = (yield* git(["commit-tree", tree, "-m", "bomb"])).stdout.trim();
        const refusedBomb = yield* link({ start: bomb, settings: { copy: ["**"], run: "x" } }).pipe(
          Effect.flip,
        );
        assert.include(refusedBomb.message, "too many files");

        // A failed setup replaces nothing: the thread keeps the image it had.
        failing = true;
        const failed = yield* link({
          start: main,
          image: "image-3",
          target: shared!.target,
        }).pipe(Effect.flip);
        assert.include(failed.message, "The project's VM setup failed (exit code 2).");
        assert.include(failed.message, "No file to copy matched: gone\nno");
        assert.equal((yield* inodeOf(shared!.target)).ino, shared?.ino);
        failing = false;

        // Without threads the newest three stay for each VM image, and none made for one thread's
        // access. One a thread links stays however old it is.
        const store = layers.storeOf({
          gitDirectory: path.join(project, ".git"),
          branch: "",
          served: Effect.undefined,
        });
        const newer = yield* link({ start: main, image: "image-2" });
        const own = yield* link({ start: main, access: "own" });
        for (const name of yield* fs.readDirectory(baseDir)) {
          if (name.startsWith("thread-") && path.join(baseDir, name) !== shared!.target) {
            yield* fs.remove(path.join(baseDir, name));
          }
        }
        yield* layers.sweep;
        const left = yield* Effect.forEach(yield* fs.readDirectory(store), (name) =>
          inodeOf(path.join(store, name)),
        );
        assert.sameMembers(
          left.filter(({ links }) => links === 2n).map(({ ino }) => ino),
          [shared?.ino],
        );
        const unlinked = left.filter(({ links }) => links === 1n).map(({ ino }) => ino);
        assert.lengthOf(unlinked, 4);
        assert.includeMembers(unlinked, [joined?.ino, apart?.ino, newer?.ino]);
        assert.notInclude(unlinked, own?.ino);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
