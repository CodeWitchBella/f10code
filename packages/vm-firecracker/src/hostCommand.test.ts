// oxlint-disable effecttsgo/node-builtin-import -- gating checks for the user manager's socket once, before any Effect runs.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { HostCommand, INPUT_FILE, unanswered } from "./hostCommand.ts";

const environment = HostProcess.Environment.defaultValue();
const hasUserManager =
  environment.XDG_RUNTIME_DIR !== undefined &&
  NodeFS.existsSync(`${environment.XDG_RUNTIME_DIR}/systemd/private`);

const run = (commands: ReadonlyArray<ReadonlyArray<string>>, input?: string) =>
  Effect.flatMap(HostCommand, (host) => host.run(commands, input));

describe("HostCommand", () => {
  it.live.runIf(hasUserManager)("says how the user manager's unit ended", () =>
    Effect.gen(function* () {
      // Exact arguments, input and environment: nothing of the user manager's, nothing expanded.
      assert.deepEqual(yield* run([["/usr/bin/printf", "%s|", "$HOME", "${HOME}", "a b", "%h"]]), {
        type: "exited",
        code: 0,
        stdout: "$HOME|${HOME}|a b|%h|",
      });
      assert.deepEqual(yield* run([["/usr/bin/cat", INPUT_FILE]], "input"), {
        type: "exited",
        code: 0,
        stdout: "input",
      });
      assert.deepEqual(yield* run([["/usr/bin/env"]]), { type: "exited", code: 0, stdout: "" });
      // Only stdout is the answer.
      assert.deepEqual(yield* run([["/bin/sh", "-c", "echo warning >&2; echo answer"]]), {
        type: "exited",
        code: 0,
        stdout: "answer\n",
      });
      // The first failure ends the run.
      const failed = yield* run([
        ["/bin/sh", "-c", "exit 3"],
        ["/usr/bin/printf", "never"],
      ]);
      assert.deepEqual(failed, { type: "exited", code: 3, stdout: "" });
      assert.deepEqual(yield* run([["/bin/sh", "-c", "kill -9 $$"]]), {
        type: "exited",
        code: null,
        stdout: "",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.runIf(hasUserManager)("never takes an answer it can't read for an empty one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const answer = yield* run([["/usr/bin/true"]]).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file) => fs.readFileString(`${file}-lost`),
        }),
      );
      assert.equal(answer.type, "failed");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("says why it could not run, without a user manager", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "f10-no-manager-" });
      for (const runtime of [{}, { XDG_RUNTIME_DIR: folder }]) {
        const answer = yield* run([["/usr/bin/true"]]).pipe(
          Effect.provideService(HostProcess.Environment, runtime),
        );
        assert.equal(answer.type, "failed");
        assert.match(unanswered(answer) ?? "", /XDG_RUNTIME_DIR|user manager/u);
      }
      assert.deepEqual(yield* fs.readDirectory(folder), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
