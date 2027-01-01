import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeLoginRemovals } from "./loginRemovals.ts";

const isSaved = (id: string) =>
  id === "unknown" ? Effect.fail("unreadable settings") : Effect.succeed(id === "kept");

it.effect("after a server's end deletes only sign-ins whose removal was saved", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    // Each died in the save: nobody knows yet what the settings say.
    const died = yield* makeLoginRemovals(directory);
    for (const id of ["removed", "kept", "unknown"]) {
      yield* died.begin(id, Effect.void);
      yield* fs.rename(`${directory}/${id}.saved`, `${directory}/${id}.asked`);
    }
    // Added again since, which doesn't bring the old sign-in back.
    yield* died.begin("again", Effect.void);
    yield* died.begin("refused", Effect.fail("read-only settings"));

    const removals = yield* makeLoginRemovals(directory);
    const left = yield* removals.left((id) =>
      id === "again" ? Effect.succeed(true) : isSaved(id),
    );
    assert.deepEqual(left.toSorted(), ["again", "removed"]);
    assert.isTrue(yield* removals.isDue("again"));
    assert.deepEqual((yield* fs.readDirectory(directory)).toSorted(), [
      "again.saved",
      "removed.saved",
      "unknown.asked",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
