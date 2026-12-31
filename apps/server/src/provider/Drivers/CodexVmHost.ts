/**
 * What the host's own Codex does for VM threads: it says its version, login, models and limits,
 * signs in, and writes short texts. None of that needs a folder, so it always starts in an empty
 * one of the server's. In a project's, it would read the config, hooks and MCP servers that anyone
 * who can push to the project wrote.
 */
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import { BUNDLED_MODEL_MANIFEST } from "../ModelManifest.ts";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { discoverProjectSkills } from "./ClaudeSkills.ts";
import { resolveCodexHomeLayout } from "./CodexHomeLayout.ts";
import { LOGIN_IN_ENVIRONMENT, LOGIN_NOT_IN_FILE, MayRenewHostLogin } from "./CodexVmCredential.ts";

/**
 * No process can listen there, and Codex takes the failure for a network that is down: it goes on
 * with the login it has. Signing out would follow the first address, so it gets its own back.
 */
const WITHOUT_RENEWAL = { CODEX_REFRESH_TOKEN_URL_OVERRIDE: "https://127.0.0.1:0/oauth/token" };
const REVOKE_URL = "https://auth.openai.com/oauth/revoke";

/**
 * A spawner whose processes all start in that empty folder, whichever folder they are given. None
 * can renew the login, so one that starts with an old login waits until `renewal` has done it.
 */
export const makeHostCodexSpawner = Effect.fnUntraced(function* (
  renewal: Deferred.Deferred<Effect.Effect<void>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(providerStatusCacheDir, "codex-host");
  return ChildProcessSpawner.make(
    Effect.fnUntraced(function* (given) {
      yield* fileSystem.makeDirectory(folder, { recursive: true });
      const command = ChildProcess.setCwd(given, folder);
      if (!ChildProcess.isStandardCommand(command) || (yield* MayRenewHostLogin)) {
        return yield* spawner.spawn(command);
      }
      const { args, options } = command;
      // The others, such as `codex --version`, use no login, and the instance waits for some.
      if (args.includes("app-server") || args.includes("exec")) {
        yield* Effect.flatten(Deferred.await(renewal));
      }
      return yield* spawner.spawn(
        ChildProcess.make(command.command, args, {
          ...options,
          env: { CODEX_REVOKE_TOKEN_URL_OVERRIDE: REVOKE_URL, ...options.env, ...WITHOUT_RENEWAL },
          extendEnv: options.env === undefined || options.extendEnv === true,
        }),
      );
    }),
  );
});

/**
 * The environment of the host's Codex and its installer. In the Flatpak the gateway's fence refuses
 * new entries in $HOME, so both live in the server's own folder, as `claudeHostEnvironment` has it.
 */
export const codexHostEnvironment = Effect.fnUntraced(function* (environment: NodeJS.ProcessEnv) {
  if (!(yield* HostProcess.InFlatpak)) return environment;
  const path = yield* Path.Path;
  const home = path.join((yield* ServerConfig.ServerConfig).baseDir, "codex");
  const codexHome = path.join(home, ".codex");
  // Codex doesn't start in one that isn't there. If it can't be made, Codex says so.
  yield* Effect.ignore(
    (yield* FileSystem.FileSystem).makeDirectory(codexHome, { recursive: true, mode: 0o700 }),
  );
  return { ...environment, HOME: home, CODEX_HOME: codexHome };
});

/**
 * A host Codex that upstream's list calls broken can't write texts, and can't tell a VM how to use a
 * ChatGPT login. Only the list this server was built with counts, so that a later one can't stop
 * VM threads, which run the pinned Codex.
 */
const withoutBrokenVersion = <S extends ServerProvider>(snapshot: S): S => {
  const compatibility = resolveProviderCompatibility(
    BUNDLED_MODEL_MANIFEST.compatibility,
    snapshot.driver,
    snapshot.version,
  );
  return snapshot.enabled && snapshot.installed && compatibility?.status === "broken"
    ? {
        ...snapshot,
        status: "error",
        message: `Codex ${snapshot.version} is too old. Update it to ${compatibility.recommendedRange?.replace(">=", "") ?? "the latest version"} or newer.`,
        compatibilityAdvisory: compatibility,
      }
    : snapshot;
};

/** Says why no VM thread or text can use the instance's login. T3 holds a managed one itself. */
export const codexLoginProblem = Effect.fn("CodexVmHost.loginProblem")(function* (
  config: CodexSettings,
  environment: ProviderInstanceEnvironment | undefined,
) {
  if (config.setupMode === "managed") return Effect.undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const merged = yield* mergeProviderInstanceEnvironment(
    environment,
    yield* codexHostEnvironment(yield* HostProcess.Environment),
  );
  if (merged.CODEX_ACCESS_TOKEN?.trim()) return Effect.succeed(LOGIN_IN_ENVIRONMENT);
  const { sharedHomePath, effectiveHomePath } = yield* resolveCodexHomeLayout(
    config.homePath.trim() ? config : { ...config, homePath: merged.CODEX_HOME ?? "" },
  );
  return fileSystem.exists(path.join(effectiveHomePath ?? sharedHomePath, "auth.json")).pipe(
    Effect.orElseSucceed(() => true),
    Effect.map((inFile) => (inFile ? undefined : LOGIN_NOT_IN_FILE)),
  );
});

const withLoginProblem = <S extends ServerProvider>(snapshot: S, problem: string | undefined): S =>
  problem === undefined ||
  snapshot.status === "error" ||
  snapshot.auth.status !== "authenticated" ||
  snapshot.auth.endpoint !== undefined
    ? snapshot
    : { ...snapshot, status: "error", message: problem };

/** What a VM thread may count on of what the host's Codex says it has. */
export const codexSnapshotInVm = <S extends ServerProvider>(
  snapshot: S,
  loginProblem: string | undefined,
): S => ({
  ...withLoginProblem(withoutBrokenVersion(snapshot), loginProblem),
  // Without a sandbox of Codex's own in the guest, only Full access is what it says it is.
  supportedRuntimeModes: ["full-access"],
  // The user's own and their plugins' stay on the host, and the proxy refuses to make images.
  skills: snapshot.skills.filter(({ scope, name }) => scope === "system" && name !== "imagegen"),
  // It would send the thread and Codex's logs to OpenAI, past the VM's network policy.
  slashCommands: snapshot.slashCommands.filter(({ name }) => name !== "feedback"),
  supportsVmIsolation:
    snapshot.enabled &&
    snapshot.installed &&
    // The proxy talks only to OpenAI's own API. A login that is missing or can't be used is not
    // looked at here: each turn asks for it anew, and says what is wrong with it.
    snapshot.auth.endpoint === undefined,
});

/** With the skills a project's clone has, read as text: asking Codex would start it in there. */
export const withProjectSkills = Effect.fn("CodexVmHost.withProjectSkills")(function* <
  S extends ServerProvider,
>(snapshot: S, cwd: string) {
  const skills = new Map<string, ServerProviderSkill>();
  for (const skill of yield* discoverProjectSkills(cwd, [".agents/skills", ".codex/skills"])) {
    skills.set(skill.name, skill);
  }
  for (const skill of snapshot.skills) if (!skills.has(skill.name)) skills.set(skill.name, skill);
  return {
    ...snapshot,
    skills: [...skills.values()].toSorted((left, right) => left.name.localeCompare(right.name)),
  };
});

/** The user's own notes, and what Codex only keeps there. */
const NOT_LINKED =
  /^(?:AGENTS(?:\.override)?\.md|skills|memories|(?:archived_)?sessions|history\.jsonl|.*\.sqlite.*|log|\.?tmp)$/u;

/**
 * Removes the homes of links that killed servers left. Any younger than a day can be in use by another
 * server of this base folder. Removing one removes its links, never what they point to.
 */
const removeOldHomes = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const oldest = (yield* Clock.currentTimeMillis) - 24 * 60 * 60 * 1000;
  const isLink = (file: string) =>
    fileSystem.readLink(file).pipe(Effect.option, Effect.map(Option.isSome));
  for (const name of yield* fileSystem.readDirectory(folder)) {
    const home = path.join(folder, name);
    if (!/^codex-home-\w{6}$/u.test(name) || (yield* isLink(home))) continue;
    if (!(yield* isLink(path.join(home, "auth.lock")))) continue;
    const { mtime } = yield* fileSystem.stat(home);
    if (Option.isSome(mtime) && mtime.value.getTime() < oldest) {
      yield* fileSystem.remove(home, { recursive: true });
    }
  }
});

/**
 * The Codex home for a short text about something others wrote: the user's own, without the
 * instructions that a hostile diff could ask Codex to repeat. Codex has no switch for that. The
 * rest is linked, not copied, so there is still only one login.
 */
export const codexHomeWithoutInstructions = Effect.fn("CodexVmHost.homeWithoutInstructions")(
  function* (home: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
    // Without one there is no login or instructions either, and Codex says what is wrong.
    if (!(yield* fileSystem.exists(home))) return home;
    yield* fileSystem.makeDirectory(providerStatusCacheDir, { recursive: true });
    yield* removeOldHomes(providerStatusCacheDir).pipe(Effect.ignore);
    const linked = yield* fileSystem.makeTempDirectoryScoped({
      directory: providerStatusCacheDir,
      prefix: "codex-home-",
    });
    const names = (yield* fileSystem.readDirectory(home)).filter((name) => !NOT_LINKED.test(name));
    // Codex makes its lock file through the link if it isn't there yet.
    yield* Effect.forEach(
      new Set([...names, "auth.lock"]),
      (name) => fileSystem.symlink(path.join(home, name), path.join(linked, name)),
      { discard: true },
    );
    // A Codex that replaces the link instead of the file would leave the user a spent login. One
    // that the user made or removed meanwhile stays as it is.
    const login = path.join(linked, "auth.json");
    const userLogin = path.join(home, "auth.json");
    const read = fileSystem.readFileString(userLogin).pipe(Effect.option);
    const before = yield* read;
    yield* Effect.addFinalizer(() =>
      fileSystem.readLink(login).pipe(
        Effect.catch(() =>
          Effect.flatMap(read, (now) =>
            Option.isSome(now) && Option.isSome(before) && now.value === before.value
              ? fileSystem.copyFile(login, userLogin)
              : Effect.void,
          ),
        ),
        Effect.ignore,
      ),
    );
    return linked;
  },
);
