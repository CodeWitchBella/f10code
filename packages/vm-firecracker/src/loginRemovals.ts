/**
 * Which login VMs have to go, on disk, so that a removal survives the server's end. `asked` is written
 * before the settings are saved, `saved` after: only then does the sign-in have to be deleted.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const ASKED = ".asked";
const SAVED = ".saved";

export const makeLoginRemovals = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = Semaphore.makeUnsafe(1);
  const file = (instanceId: string, stage: string) =>
    path.join(directory, encodeURIComponent(instanceId) + stage);
  const drop = (instanceId: string, stage: string) =>
    fs.remove(file(instanceId, stage), { force: true });
  const settle = (instanceId: string) =>
    fs.rename(file(instanceId, ASKED), file(instanceId, SAVED));
  return {
    /** Writes `instanceId` down, and has it stay so only if `save` succeeds. */
    begin: Effect.fn("VmLoginRemovals.begin")(
      function* <A, E>(instanceId: string, save: Effect.Effect<A, E>) {
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        yield* fs.writeFile(file(instanceId, ASKED), new Uint8Array());
        const saved = yield* Effect.exit(save);
        // An `asked` that stays is settled at the next start, by what the settings say then.
        const written = yield* Effect.exit(
          Exit.isSuccess(saved) ? settle(instanceId) : drop(instanceId, ASKED),
        );
        return { saved, written };
      },
      (effect) => lock.withPermit(effect),
    ),
    isDue: (instanceId: string) => fs.exists(file(instanceId, SAVED)),
    done: (instanceId: string) => drop(instanceId, SAVED),
    /**
     * What an earlier server left to delete. `isSaved` says whether an instance is in the settings;
     * where it can't tell, nothing is decided.
     */
    left: Effect.fn("VmLoginRemovals.left")(
      function* <E>(isSaved: (instanceId: string) => Effect.Effect<boolean, E>) {
        const names = (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory) : [];
        const idsAt = (stage: string) =>
          names
            .filter((name) => name.endsWith(stage))
            .map((name) => decodeURIComponent(name.slice(0, -stage.length)));
        const due = new Set(idsAt(SAVED));
        for (const instanceId of idsAt(ASKED)) {
          yield* Effect.gen(function* () {
            if (yield* isSaved(instanceId)) return yield* drop(instanceId, ASKED);
            yield* settle(instanceId);
            due.add(instanceId);
          }).pipe(Effect.ignoreCause({ log: true }));
        }
        return [...due];
      },
      (effect) => lock.withPermit(effect),
    ),
  };
});
