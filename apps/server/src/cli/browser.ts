import { browserSetupCommand } from "@t3tools/shared/hostCommands";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentPreviewOpenUrl } from "@t3tools/contracts/environmentHttp";
import type { BrowserLinkTarget } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { runningFromDeb } from "../gateway/gatewayEntry.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  authLocationFlags,
  baseDirFlag,
  type CliAuthLocationFlags,
  resolveCliAuthConfig,
} from "./config.ts";
import { isUnreachable, noSocketError, serverClient, viaHostSocket } from "./runningServer.ts";
import { ThreadServerNotRunningError } from "./thread.ts";

const installedBrowser = Effect.fn("browserSetup.installedBrowser")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(baseDir, "tools", "chrome-headless-shell");
  for (const platform of yield* fs.readDirectoryEntries(root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => []),
  )) {
    for (const version of yield* fs.readDirectoryEntries(path.join(root, platform)).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed(() => []),
    )) {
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

const isPreviewOpenUrl = Schema.is(EnvironmentPreviewOpenUrl);
// Past this the server may still open the page, so the fallback can show it twice.
const OPEN_IN_THREAD_TIMEOUT = "30 seconds";

/**
 * Opens `url` in the browser of the thread whose terminal runs this command. A page T3's browser
 * can't take, a server that answers `"system"`, or a failure to reach it goes to this host's
 * browser. No path can confirm a page is shown, so it always prints the URL and succeeds.
 */
export const openBrowserUrl = Effect.fn("cli.browser.open")(function* <E1, R1, E2, R2>(input: {
  readonly url: string;
  readonly openInThread: (
    threadId: ThreadId,
    url: string,
  ) => Effect.Effect<BrowserLinkTarget, E1, R1>;
  readonly openOnHost: (url: string) => Effect.Effect<void, E2, R2>;
}) {
  const env = yield* HostProcess.Environment;
  const threadId = env[AGENT_THREAD_ENV]?.trim();
  if (threadId && isPreviewOpenUrl(input.url)) {
    const opened = yield* Effect.exit(input.openInThread(ThreadId.make(threadId), input.url));
    if (Exit.isSuccess(opened) && opened.value === "app") {
      return yield* Console.error(
        `Opened in T3 Code's browser. If the page does not load, use this URL: ${input.url}`,
      );
    }
  }
  // xdg-open hands URLs to $BROWSER, which is this command.
  const hostEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== "BROWSER"),
  );
  const launched = yield* Effect.exit(
    input.openOnHost(input.url).pipe(Effect.provideService(HostProcess.Environment, hostEnv)),
  );
  yield* Console.error(
    Exit.isSuccess(launched)
      ? `Opened in this host's default browser. If no page opens, use this URL: ${input.url}`
      : `No browser could open the page. Use this URL: ${input.url}`,
  );
});

const openInThread = Effect.fn("cli.browser.openInThread")(function* (
  flags: CliAuthLocationFlags,
  threadId: ThreadId,
  url: string,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  // Checked before the auth layer starts: that layer creates state, and no server means no state to use.
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  const { origin, socketPath, pid } = runtimeState.value;
  if (isUnreachable(runtimeState.value)) return yield* noSocketError(pid);
  return yield* Effect.gen(function* () {
    const client = yield* serverClient(origin, [AuthPreviewOperateScope]);
    const { target } = yield* client.preview.open({ headers: {}, payload: { threadId, url } });
    return target;
  }).pipe(
    Effect.timeout(OPEN_IN_THREAD_TIMEOUT),
    Effect.scoped,
    viaHostSocket(socketPath),
    Effect.provideService(References.MinimumLogLevel, "Error"),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const browserOpenCommand = Command.make("open", {
  ...authLocationFlags,
  url: Argument.String("url").pipe(Argument.withDescription("The page to open.")),
}).pipe(
  Command.withDescription(
    "Open a URL in the browser of the thread whose terminal runs this, or else in this host's browser.",
  ),
  Command.withHandler(({ url, ...flags }) =>
    Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* openBrowserUrl({
        url,
        openInThread: (threadId, target) => openInThread(flags, threadId, target),
        openOnHost: launcher.launchBrowser,
      });
    }).pipe(Effect.provide(ExternalLauncher.layer)),
  ),
);

export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Open pages in T3's browser and set it up on this host."),
  Command.withSubcommands([setupCommand, browserOpenCommand]),
);
