/**
 * What the host's own Codex does for VM threads: it says its version, login, models and limits,
 * signs in, and writes short texts. None of that needs a folder, so it always starts in an empty
 * one of the server's. In a project's, it would read the config, hooks and MCP servers that anyone
 * who can push to the project wrote.
 */
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import { discoverProjectSkills } from "./ClaudeSkills.ts";

/** A spawner whose processes all start in that empty folder, whichever folder they are given. */
export const makeHostCodexSpawner = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(providerStatusCacheDir, "codex-host");
  return ChildProcessSpawner.make((command) =>
    fileSystem
      .makeDirectory(folder, { recursive: true })
      .pipe(Effect.andThen(spawner.spawn(ChildProcess.setCwd(command, folder)))),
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

/** What a VM thread may count on of what the host's Codex says it has. */
export const codexSnapshotInVm = <S extends ServerProvider>(snapshot: S): S => ({
  ...snapshot,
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
