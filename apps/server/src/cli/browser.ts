import { browserSetupCommand } from "@t3tools/shared/hostCommands";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { runningFromDeb } from "../gateway/gatewayEntry.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";

const installedBrowser = Effect.fn("browserSetup.installedBrowser")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(baseDir, "tools", "chrome-headless-shell");
  for (const platform of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))) {
    for (const version of yield* fs
      .readDirectory(path.join(root, platform))
      .pipe(Effect.orElseSucceed(() => []))) {
      const executable = path.join(root, platform, version, "chrome-headless-shell");
      if (yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false))) {
        return Option.some(executable);
      }
    }
  }
  return Option.none<string>();
});

/**
 * Chrome starts without fonts, but pages then render no text. Without
 * fontconfig there is no `fc-match` at all, which counts as no font.
 */
const fontAvailable = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const font = yield* spawner
    .string(
      ChildProcess.make("fc-match", ["--format=%{file}", "sans-serif"], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  return font.trim() !== "";
}).pipe(Effect.withSpan("browserSetup.fontAvailable"));

const setupCommand = Command.make("setup", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Check this Linux host for T3's browser, and print the commands that allow Chrome's sandbox and install its libraries and fonts.",
  ),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") {
        return yield* Console.log("Nothing to set up: T3's browser runs as is on this system.");
      }
      const env = yield* HostProcess.Environment;
      const isRoot = (yield* HostProcess.UserId) === 0;
      // The server can write the browser this starts, and on a script install this program too.
      if (isRoot && env.SUDO_USER !== undefined && env.SUDO_USER !== "root") {
        return yield* Console.log(
          "Run this again without sudo. It prints the commands that need root; they don't run T3 Code.",
        );
      }
      // The package's server and browser run under its gateway's profile, which this shell doesn't.
      const fromDeb = yield* runningFromDeb;
      const restricted = !fromDeb && (yield* PreviewBrowserHost.usernsRestricted);
      const needsProfile = !fromDeb && (yield* PreviewBrowserHost.sandboxBlocked);
      const browser = yield* installedBrowser(
        yield* resolveBaseDir(Option.getOrUndefined(baseDir)),
      );
      const missing = Option.isSome(browser)
        ? yield* PreviewBrowserHost.missingLibraries(browser.value)
        : [];
      const needsFonts = !(yield* fontAvailable);
      // Root's own shell may have no sudo, as in a container.
      const print = (command: string) =>
        Console.log(`\n${isRoot ? command.replaceAll("sudo ", "") : command}\n`);
      const allowSandbox = print(browserSetupCommand({ need: "sandbox" }) ?? "");

      if (needsProfile) {
        yield* Console.log(
          `This host blocks the sandbox T3's browser runs in. This installs an AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} that allows it:`,
        );
        yield* allowSandbox;
      }
      if (missing.length > 0 || needsFonts) {
        const lacks = [
          ...missing,
          ...(needsFonts ? ["fontconfig with a font for its text"] : []),
        ].join(", ");
        const command = browserSetupCommand({
          need: "libraries",
          ...(yield* PreviewBrowserHost.browserPackages),
        });
        yield* Console.log(
          command === null
            ? `T3's browser is missing ${lacks}. Install them with this host's package manager.`
            : `T3's browser is missing ${lacks}. This installs what it needs:`,
        );
        if (command !== null) yield* print(command);
      }
      if (needsProfile || missing.length > 0 || needsFonts) {
        return yield* Console.log("Restart the T3 server if browser tabs were already open.");
      }
      if (isRoot && !PreviewBrowserHost.sandboxDisabled(env)) {
        return yield* Console.log(new PreviewBrowserHost.PreviewBrowserRootError().message);
      }
      yield* Console.log(
        Option.isSome(browser)
          ? "This host is ready for T3's browser."
          : "Chrome's sandbox is allowed here. T3's browser installs on first use; if it then reports missing libraries, run this again.",
      );
      // Only root can see whether a profile that is on disk is loaded too.
      if (restricted) {
        yield* Console.log(
          `If the browser still reports a blocked sandbox, the AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} is not loaded. This loads it:`,
        );
        yield* allowSandbox;
      }
    }),
  ),
);

export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Manage T3's headless browser on this host."),
  Command.withSubcommands([setupCommand]),
);
