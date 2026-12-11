import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeVmSlots, SLOT_MAP_FILE } from "./vmSlots.ts";

describe("vmSlots", () => {
  it.live("gives each VM the first free slot, keeps it, and frees it again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" });
      const input = {
        mapDirectory: path.join(root, "slot-map"),
        slotsDirectory: path.join(root, "slots"),
      };
      yield* fs.makeDirectory(input.mapDirectory);
      // Slot 1's directory outlived its map entry: it holds something, so no thread gets it.
      yield* fs.makeDirectory(path.join(input.slotsDirectory, "00001"), { recursive: true });
      // Two T3 homes of one user, sharing the map.
      const first = yield* makeVmSlots(input);
      const second = yield* makeVmSlots(input);

      const ids = Array.from({ length: 12 }, (_, index) => `vm-${index}`);
      const assigned = yield* Effect.forEach(
        ids,
        (id, index) => (index % 2 === 0 ? first : second).slotFor(id),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        [...assigned].sort((left, right) => left - right),
        [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      );
      assert.equal(yield* second.slotFor("vm-0"), assigned[0]);

      yield* first.freeSlot("vm-0");
      assert.isTrue(Option.isNone(yield* second.lookup("vm-0")));
      assert.equal(yield* second.slotFor("vm-new"), assigned[0]);
      const written = JSON.parse(
        yield* fs.readFileString(path.join(input.mapDirectory, SLOT_MAP_FILE)),
      );
      assert.equal(written.slots["vm-new"], assigned[0]);
      assert.isUndefined(written.slots["vm-0"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never reads an unreadable map as empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-slots-" });
      yield* fs.writeFileString(path.join(root, SLOT_MAP_FILE), "{");
      const slots = yield* makeVmSlots({ mapDirectory: root, slotsDirectory: root });
      const error = yield* Effect.flip(slots.slotFor("vm"));
      assert.equal(error.reason, "unreadable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
