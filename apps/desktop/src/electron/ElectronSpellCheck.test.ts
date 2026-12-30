import * as NodeEvents from "node:events";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as ElectronApp from "./ElectronApp.ts";
import * as ElectronSpellCheck from "./ElectronSpellCheck.ts";

describe("ElectronSpellCheck", () => {
  it.effect("gives sessions no language until allowed, then one session at a time", () =>
    Effect.gen(function* () {
      const app = new NodeEvents.EventEmitter();
      const changes = yield* Queue.unbounded<readonly [string, ReadonlyArray<string>]>();
      const createSession = (name: string) => {
        const session = Object.assign(new NodeEvents.EventEmitter(), {
          availableSpellCheckerLanguages: ["en-GB", "en-US"],
          getSpellCheckerLanguages: () => ["en-US"],
          setSpellCheckerDictionaryDownloadURL: () => undefined,
          setSpellCheckerLanguages: (languages: ReadonlyArray<string>) => {
            Queue.offerUnsafe(changes, [name, languages]);
          },
        });
        app.emit("session-created", session);
        return session;
      };
      const layer = ElectronSpellCheck.layer.pipe(
        Layer.provide(
          Layer.succeed(ElectronApp.ElectronApp, {
            ...ElectronApp.make,
            preferredSystemLanguages: Effect.succeed(["en-GB"]),
            on: (eventName, listener) =>
              Effect.sync(() => {
                app.on(eventName, listener as never);
              }),
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      );

      yield* Effect.gen(function* () {
        const spellCheck = yield* ElectronSpellCheck.ElectronSpellCheck;
        const first = createSession("first");
        createSession("second");
        assert.deepEqual(yield* Queue.takeAll(changes), [
          ["first", []],
          ["second", []],
        ]);

        yield* spellCheck.setDownloadsAllowed(true);
        assert.deepEqual(yield* Queue.take(changes), ["first", ["en-GB"]]);
        assert.equal(yield* Queue.size(changes), 0);
        first.emit("spellcheck-dictionary-initialized", {}, "en-GB");
        assert.deepEqual(yield* Queue.take(changes), ["second", ["en-GB"]]);

        yield* spellCheck.setDownloadsAllowed(false);
        assert.deepEqual(yield* Queue.takeAll(changes), [
          ["first", []],
          ["second", []],
        ]);
        createSession("third");
        assert.deepEqual(yield* Queue.takeAll(changes), [["third", []]]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
