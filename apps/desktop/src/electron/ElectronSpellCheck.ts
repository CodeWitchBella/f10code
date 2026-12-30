import { spellcheckDictionariesUrl } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type * as Electron from "electron";

import { resolveSpellCheckerLanguages } from "../window/SpellCheckerLanguages.ts";
import * as ElectronApp from "./ElectronApp.ts";

const DICTIONARY_READY_TIMEOUT = Duration.seconds(30);

class SpellCheckLanguagesError extends Schema.TaggedError<SpellCheckLanguagesError>()(
  "SpellCheckLanguagesError",
  { cause: Schema.Defect() },
) {}

/**
 * Outside macOS, whose own checker needs none, Chromium downloads a dictionary for each language a
 * session has. So every session starts without one, and gets its languages only once the local
 * environment has said that non-essential connections are allowed.
 */
export class ElectronSpellCheck extends Context.Service<
  ElectronSpellCheck,
  {
    readonly setDownloadsAllowed: (allowed: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronSpellCheck") {}

/** Gives `session` its languages, and settles once each dictionary has loaded or failed to. */
const loadDictionaries = (session: Electron.Session, languages: ReadonlyArray<string>) =>
  Effect.callback<void, SpellCheckLanguagesError>((resume) => {
    const waiting = new Set(languages);
    const settled = (_event: Electron.Event, language: string) => {
      waiting.delete(language);
      if (waiting.size === 0) resume(Effect.void);
    };
    session.on("spellcheck-dictionary-initialized", settled);
    session.on("spellcheck-dictionary-download-failure", settled);
    try {
      session.setSpellCheckerLanguages([...languages]);
    } catch (cause) {
      resume(Effect.fail(new SpellCheckLanguagesError({ cause })));
    }
    return Effect.sync(() => {
      session.removeListener("spellcheck-dictionary-initialized", settled);
      session.removeListener("spellcheck-dictionary-download-failure", settled);
    });
  }).pipe(Effect.timeoutOption(DICTIONARY_READY_TIMEOUT));

/** @public */
export const make = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) === "darwin") {
    return ElectronSpellCheck.of({
      setDownloadsAllowed: Effect.fn("desktop.spellCheck.setDownloadsAllowed")(() => Effect.void),
    });
  }
  const electronApp = yield* ElectronApp.ElectronApp;
  const pending = yield* Queue.unbounded<Electron.Session>();
  const enabling = yield* FiberHandle.make<void>();
  const seededLanguages = new Map<Electron.Session, ReadonlyArray<string>>();
  let allowed = false;

  // Runs before the new session looks for its dictionary: Chromium's download starts a task later.
  yield* electronApp.on("session-created", (session: Electron.Session) => {
    session.setSpellCheckerDictionaryDownloadURL(
      spellcheckDictionariesUrl(process.versions.electron),
    );
    seededLanguages.set(session, session.getSpellCheckerLanguages());
    session.setSpellCheckerLanguages([]);
    if (allowed) Queue.offerUnsafe(pending, session);
  });

  const enable = Effect.fn("desktop.spellCheck.enable")(
    function* (session: Electron.Session) {
      const seeded = seededLanguages.get(session) ?? [];
      const languages = resolveSpellCheckerLanguages(
        seeded,
        yield* electronApp.preferredSystemLanguages,
        session.availableSpellCheckerLanguages,
      ) ?? [...(seeded.length > 0 ? seeded : ["en-US"])];
      yield* loadDictionaries(session, languages);
    },
    Effect.catch((cause) => Effect.logWarning("Could not turn on spellcheck.", { cause })),
  );
  // One session at a time: they share one dictionary file, and sessions downloading it together
  // read each other's half-written copy, which Chromium deletes as corrupt.
  const enablePending = Queue.take(pending).pipe(Effect.flatMap(enable), Effect.forever);

  return ElectronSpellCheck.of({
    setDownloadsAllowed: Effect.fn("desktop.spellCheck.setDownloadsAllowed")(function* (next) {
      if (next === allowed) return;
      allowed = next;
      if (next) {
        yield* Queue.offerAll(pending, seededLanguages.keys());
        yield* FiberHandle.run(enabling, enablePending);
        return;
      }
      yield* FiberHandle.clear(enabling);
      yield* Queue.clear(pending);
      for (const session of seededLanguages.keys()) session.setSpellCheckerLanguages([]);
    }),
  });
});

export const layer = Layer.effect(ElectronSpellCheck, make);
