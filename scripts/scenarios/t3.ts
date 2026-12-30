/// <reference lib="dom" />
// `test` for web scenarios: e2e's web test plus `t3`, which seeds state and opens the signed-in
// app. `t3-mobile.ts` is the same for the iOS app.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { test as base, type Cookie } from "@e2e-dev/web";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { ProjectMutation } from "@t3tools/contracts/project";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import { vmWorkspaceCwd } from "@t3tools/contracts/vm";
import { expect } from "e2e";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Cookies from "effect/http/Cookies";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { run, ScenarioError } from "./shell.ts";
import { hasKvm } from "./start-app.ts";

export interface T3State {
  /** Creates a git repository holding `files` and adds it as a project. Returns its path. */
  readonly project: (
    title: string,
    files?: Readonly<Record<string, string | Uint8Array>>,
  ) => Promise<string>;
  /**
   * Starts a thread in a new VM and plays one replayed turn per message before returning. Without
   * KVM it skips the scenario. `model` is a recording from
   * apps/server/scripts/vm-replay/recordings.ts: showcase, todo-list, approval, question,
   * multi-turn, command-output, bench-heavy, bench-stream.
   */
  readonly thread: (input: {
    readonly project: string;
    readonly title: string;
    readonly messages: ReadonlyArray<string>;
    readonly model?: string;
  }) => Promise<T3Thread>;
}

export interface T3Thread {
  readonly threadId: string;
}

export interface T3 extends T3State {
  /** Registers a project created through the UI for deletion during fixture teardown. */
  readonly trackProject: (id: string) => void;
  /**
   * Opens the app, signed in, at a path or on a thread `t3.thread` returned. Opening the thread
   * by its link is the reliable way to reach it: a sidebar row covers its own title text.
   */
  readonly open: (target?: string | T3Thread, settings?: Partial<ClientSettings>) => Promise<void>;
  /** Opens a file of the shown thread in its side panel. The chat of a VM thread links to none. */
  readonly openFile: (path: string) => Promise<void>;
  /** Attaches a file to the message being written, without sending it. */
  readonly attachFile: (name: string, contents: string | Uint8Array) => Promise<void>;
  /**
   * Attaches a file to the shown composer and opens its preview. This is the way to look at a
   * document: the Files panel of a VM thread reads only text, and a draft has no files.
   */
  readonly previewAttachment: (name: string, contents: string | Uint8Array) => Promise<void>;
}

/** e2e's fixtures are promise functions; this is the one place an Effect becomes a promise. */
export const runPromise = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

/**
 * Skips the running scenario, with the reason, on a machine that cannot start a VM. `t3.thread`
 * calls it; a scenario that starts its thread another way calls it first.
 */
export const requireVm = async () => {
  base.skip(!(await runPromise(hasKvm)), "needs a VM, and this machine has no usable /dev/kvm");
};

const decodeLaunched = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

const decodeRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.String, startedAt: Schema.String })),
);

type ServerApi = {
  readonly client: HttpApiClient.ForApi<typeof EnvironmentHttpApi>;
  readonly headers: { readonly authorization: string };
};

/**
 * One API client per running server, signed in once. Each CLI call starts a process that takes
 * about 0.7 s before it does anything, so per-test state goes through the server's HTTP API. A
 * server started again on the same home, as the second server is for each test, gets a new one.
 */
const serverApis = new Map<string, Promise<ServerApi>>();

const uuid = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.provide(NodeCrypto.layer),
);

/** State for the server on `home`, made through the app's own CLI and API: real events, not inserted rows. */
export function makeState(home: string, env: NodeJS.ProcessEnv = {}) {
  const cli = Effect.fn("scenario.cli")(function* (
    args: ReadonlyArray<string>,
    allowExit: ReadonlyArray<number> = [0],
  ) {
    const hostEnvironment = yield* HostProcess.Environment;
    return yield* run(
      yield* HostProcess.ExecutablePath,
      ["apps/server/src/bin.ts", ...args, "--base-dir", home],
      {
        cwd: APP_DIR,
        env: { PATH: hostEnvironment.PATH, HOME: hostEnvironment.HOME, ...env },
        allowExit,
      },
    );
  });

  // The server writes its origin beside its database once it listens. It also prints its pairing
  // token, which can come first, so a missing file is read again.
  const runtimeState = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* decodeRuntimeState(
      yield* fs.readFileString(path.join(home, "userdata", "server-runtime.json")),
    );
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("50 millis"),
      times: 100,
      while: (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
    }),
  );
  const connect = Effect.fn("scenario.connect")(function* (origin: string) {
    const issued = yield* cli(["auth", "session", "issue", "--token-only", "--label", "scenario"]);
    const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
    return { client, headers: { authorization: `Bearer ${issued.stdout.trim()}` } };
  }, Effect.provide(FetchHttpClient.layer));
  const api = Effect.gen(function* () {
    const { origin, startedAt } = yield* runtimeState;
    const key = `${home}\n${origin}\n${startedAt}`;
    return yield* Effect.tryPromise({
      try: () => {
        const known = serverApis.get(key);
        if (known !== undefined) return known;
        const connecting = runPromise(connect(origin));
        serverApis.set(key, connecting);
        // A failed sign-in is not kept: the next test tries again.
        connecting.catch(() => serverApis.delete(key));
        return connecting;
      },
      catch: (cause) => new ScenarioError({ message: `Could not reach the server API: ${cause}` }),
    });
  });
  const mutate = Effect.fn("scenario.mutate")(function* (mutation: ProjectMutation) {
    const { client, headers } = yield* api;
    return yield* client.projects
      .mutate({ headers, payload: mutation })
      .pipe(
        Effect.mapError((cause) => new ScenarioError({ message: `${mutation.type}: ${cause}` })),
      );
  });
  const projects: Array<ProjectId> = [];
  const workspaces: Array<string> = [];

  const project = Effect.fn("scenario.project")(function* (
    title: string,
    files: Readonly<Record<string, string | Uint8Array>>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Its own folder per test: the server and this home outlive one test. Not below the home, which
    // lies in this checkout: the server starts no program from a repository around a project, such as
    // the fake `glab` in the home's `bin`.
    const parent = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: "t3-scenario-" }));
    workspaces.push(parent);
    const workspace = path.join(parent, title);
    for (const [file, content] of Object.entries({ "README.md": "", ...files })) {
      yield* fs.makeDirectory(path.dirname(path.join(workspace, file)), { recursive: true });
      yield* typeof content === "string"
        ? fs.writeFileString(path.join(workspace, file), content)
        : fs.writeFile(path.join(workspace, file), content);
    }
    const git = (args: ReadonlyArray<string>) => run("git", args, { cwd: workspace });
    const author = ["-c", "user.name=Scenario", "-c", "user.email=scenario@example.invalid"];
    yield* git(["init", "--quiet", "--initial-branch=main"]);
    yield* git(["add", "--all"]);
    yield* git([...author, "commit", "--quiet", "--message", "Initial commit"]);
    const created = yield* mutate({
      type: "project.create",
      commandId: CommandId.make(yield* uuid),
      projectId: ProjectId.make(yield* uuid),
      title,
      workspaceRoot: workspace,
    });
    projects.push(created.id);
    return workspace;
  });

  const thread = Effect.fn("scenario.thread")(function* (input: {
    readonly project: string;
    readonly title: string;
    readonly messages: ReadonlyArray<string>;
    readonly model?: string;
  }) {
    // Exit code 2 means the turn waits for an answer, which a scenario may want to start from.
    const turn = (args: ReadonlyArray<string>) =>
      cli(["thread", ...args, "--wait", "--json"], [0, 2]);
    const [first = "Start", ...rest] = input.messages;
    const replay = [
      "--provider",
      "vmReplay",
      "--worktree",
      "main",
      "--model",
      input.model ?? "multi-turn",
    ];
    const started = yield* turn(["start", input.project, first, "--title", input.title, ...replay]);
    const { threadId } = yield* decodeLaunched(started.stdout);
    for (const message of rest) yield* turn(["send", threadId, message]);
    return { threadId } satisfies T3Thread;
  });

  return {
    cli,
    trackProject: (id: string) => {
      projects.push(ProjectId.make(id));
    },
    state: {
      project: (title, files = {}) => runPromise(project(title, files)),
      thread: async (input) => {
        await requireVm();
        return runPromise(thread(input));
      },
    } satisfies T3State,
    // The server outlives the test, so the next one must not see this one's projects.
    cleanup: Effect.forEach(
      projects,
      (projectId) =>
        Effect.flatMap(uuid, (commandId) =>
          mutate({
            type: "project.delete",
            commandId: CommandId.make(commandId),
            projectId,
            force: true,
          }),
        ),
      { discard: true },
    ).pipe(
      Effect.andThen(Effect.service(FileSystem.FileSystem)),
      Effect.flatMap((fs) =>
        Effect.forEach(
          workspaces,
          (workspace) =>
            // The server's Git can still be writing there.
            fs
              .remove(workspace, { recursive: true, force: true })
              .pipe(Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 10 })),
          { discard: true },
        ),
      ),
    ),
  };
}

const sameSite = { lax: "Lax", strict: "Strict", none: "None" } as const;

/**
 * Signs in the way the pairing page does and returns the session cookies. Opening the page
 * instead races its reload after sign-in against the test's next `app.open`.
 */
const signIn = Effect.fn("scenario.signIn")(function* (baseUrl: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const credential = yield* fs.readFileString(path.join(T3_HOME, "browser-dev-token"));
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl });
  // Only the cookies are read: a proof runs this against a base server whose body may differ.
  const response = yield* client.auth
    .browserSession({ payload: { credential }, responseMode: "response-only" })
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.retry({
        schedule: Schedule.spaced("500 millis"),
        while: (error) => {
          if (!HttpClientError.isHttpClientError(error)) return false;
          const status = error.response?.status;
          return (
            error.reason._tag === "TransportError" ||
            status === 502 ||
            status === 503 ||
            status === 504
          );
        },
      }),
      Effect.timeout("15 seconds"),
    );
  // Drops the expired cookies that only clear an older session.
  const cookies = Cookies.mergeIntoArray(
    [],
    baseUrl,
    response.cookies,
    yield* Clock.currentTimeMillis,
  );
  return cookies.map(({ name, value, options = {} }): Cookie => ({
    name,
    value,
    // The server sets no Domain and `Path=/`, which is what a cookie for the origin gets.
    url: baseUrl,
    ...(options.expires && { expires: Math.floor(options.expires.getTime() / 1000) }),
    ...(options.httpOnly !== undefined && { httpOnly: options.httpOnly }),
    ...(options.secure !== undefined && { secure: options.secure }),
    ...(options.sameSite && { sameSite: sameSite[options.sameSite] }),
  }));
}, Effect.provide(FetchHttpClient.layer));

/** The id every thread link starts with, asked of the server the app talks to. */
export const environmentId = (baseUrl: string) =>
  HttpClient.get(`${baseUrl}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
    ),
    Effect.map((environment) => environment.environmentId),
    Effect.provide(FetchHttpClient.layer),
  );

/** The typed RPC client of the server on `home` at `origin`, signed in through its own CLI. */
export const rpcClient = Effect.fn("scenario.rpcClient")(function* (home: string, origin: string) {
  const issued = yield* makeState(home).cli(["auth", "session", "issue", "--token-only"]);
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(issued.stdout.trim()),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
  );
  // Built into the caller's scope: `Effect.provide` would close the socket once `make` returns.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});

export const test = base.extend<{ t3: T3 }>({
  t3: async ({ app, browser, screen }, use) => {
    const { state, cleanup, trackProject } = makeState(T3_HOME);
    const attachFile = async (name: string, contents: string | Uint8Array) => {
      const picker = '[data-chat-composer-form] input[type="file"]';
      await browser.locator(picker).waitFor({ state: "attached" });
      await browser.evaluate(
        ({ picker, name, base64 }) => {
          const input = document.querySelector<HTMLInputElement>(picker)!;
          const files = new DataTransfer();
          const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
          files.items.add(new File([bytes], name));
          input.files = files.files;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return null;
        },
        { picker, name, base64: Buffer.from(contents).toString("base64") },
      );
    };
    await use({
      ...state,
      trackProject,
      open: async (target = "/", settings) => {
        if (settings) {
          await browser.addInitScript(
            (value) => localStorage.setItem("t3code:client-settings:v1", value),
            JSON.stringify(settings),
          );
        }
        const baseUrl = app.baseUrl ?? "";
        await browser.setCookies(await runPromise(signIn(baseUrl)));
        await app.open(
          typeof target === "string"
            ? target
            : `/${await runPromise(environmentId(baseUrl))}/${target.threadId}`,
        );
        // The first page of a dev server compiles the whole app, which can take over 30 seconds.
        await browser.locator("#boot-shell").waitFor({ state: "detached", timeout: 120_000 });
      },
      openFile: async (path) => {
        await screen.getByTestId("composer-editor").waitFor();
        await browser.keyboard.press("Control+p");
        // An open Files panel has a search box and rows of the same names.
        const picker = screen.getByTestId("project-file-picker");
        await picker.getByPlaceholder("Search files…").fill(path);
        const option = picker.getByRole("option", path, { exact: false });
        await option.waitFor();
        // Results still arriving replace the row, and a tap on the old one does nothing. A tap that
        // did work closes the picker, maybe under the next tap.
        await expect
          .poll(async () => {
            if (await option.isVisible()) await option.tap({ timeout: 2_000 }).catch(() => {});
            return picker.isVisible();
          })
          .toBe(false);
      },
      attachFile,
      previewAttachment: async (name, contents) => {
        await attachFile(name, contents);
        // The label starts with the kind of the attachment, in the language of the app.
        const attachment = `button[aria-label*=", ${name}, "]`;
        // A cold Vite reloads the page when it first meets a preview worker, which closes the dialog.
        await browser.addInitScript((attachment) => {
          new MutationObserver((_, observer) => {
            const button = document.querySelector<HTMLElement>(attachment);
            if (button === null) return;
            observer.disconnect();
            button.click();
          }).observe(document, { childList: true, subtree: true });
        }, attachment);
        await browser.locator(attachment).first().click();
      },
    });
    await runPromise(cleanup);
  },
});

/**
 * Files for `t3.project` that make its new-thread draft, at `t3.open("/")`, work on the default
 * branch. Such a draft shows neither the project folder's changes nor its Git actions: a thread's
 * work is in its VM.
 */
export const DRAFT_IN_FOLDER = {
  "t3.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
};

/**
 * Files for `t3.project` that make every turn of a VM thread leave `edits` in its work tree, so the
 * turn has a diff. The hook is the project's own: the VM's Claude runs it when a prompt arrives.
 */
export const turnEdits = (edits: Readonly<Record<string, string>>) => ({
  ".claude/settings.json": JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "cp -r .edits/. ." }] }] },
  }),
  ...Object.fromEntries(
    Object.entries(edits).map(([file, contents]) => [`.edits/${file}`, contents]),
  ),
});

/**
 * Reads a text file from a thread's VM as the Files tab does. Empty while there is none. `file` is
 * relative to the VM's `/workspace`, which holds the project's committed files.
 */
export const readGuestFile = (origin: string, thread: T3Thread, file: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(T3_HOME, origin);
      const read = yield* client["projects.readFile"]({
        cwd: vmWorkspaceCwd(ThreadId.make(thread.threadId)),
        relativePath: file,
        allowMissing: true,
      });
      return read.contents;
    }).pipe(Effect.scoped),
  );

/**
 * Opens the thread's first terminal on a shell whose startup runs `command` before it reads any
 * line, with the terminal's own echo off. Returns a way to run other commands in the same VM.
 */
export const openStartingShell = async (origin: string, thread: T3Thread, command: string) => {
  const threadId = ThreadId.make(thread.threadId);
  const withClient = <A, E>(
    use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E>,
  ) => runPromise(rpcClient(T3_HOME, origin).pipe(Effect.flatMap(use), Effect.scoped));
  const open = (terminalId: string) =>
    withClient((client) =>
      client["terminal.open"]({ threadId, terminalId, cwd: vmWorkspaceCwd(threadId) }),
    );
  const helper = (line: string) =>
    withClient((client) =>
      client["terminal.write"]({ threadId, terminalId: "helper", data: `${line}\r` }),
    );
  await open("helper");
  await helper(
    `echo 'stty icanon -echo; exec ${command}' > ~/.bash_profile; echo ready > shell-ready`,
  );
  await expect.poll(() => readGuestFile(origin, thread, "shell-ready")).toBe("ready\n");
  await open(DEFAULT_TERMINAL_ID);
  return helper;
};

/** Test option for a web scenario: the iOS target skips it. */
export const WEB = { platforms: ["web"] } as const;
