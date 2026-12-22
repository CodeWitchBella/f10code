// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads the probe settings file inside the SDK mock callback.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect("lists a project's commands and skills from its files, without starting Claude", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      throw new Error("Claude Code would load the project's settings");
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped();
    const project = path.join(root, "project");
    const cwd = path.join(project, "packages", "app");
    const commands = path.join(cwd, ".claude", "commands");
    const skills = path.join(cwd, ".claude", "skills");
    const write = (file: string, contents: string) =>
      fileSystem
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)));
    yield* fileSystem.makeDirectory(path.join(project, ".git"), { recursive: true });
    yield* write(path.join(project, ".claude", "commands", "release.md"), "# Ship it\n\nSteps");
    yield* write(
      path.join(commands, "db", "migrate.md"),
      "---\ndescription: Run migrations\nargument-hint: [up|down]\n---\nGo",
    );
    yield* write(path.join(skills, "review", "SKILL.md"), "---\ndescription: Review\n---\n");
    // A project's links must not reach the rest of the host.
    const outside = path.join(root, "outside");
    yield* write(path.join(outside, "secret.md"), "secret");
    yield* write(path.join(outside, "SKILL.md"), "---\ndescription: secret\n---\n");
    yield* fileSystem.symlink(path.join(outside, "secret.md"), path.join(commands, "file.md"));
    yield* fileSystem.symlink(outside, path.join(commands, "folder"));
    yield* fileSystem.symlink(outside, path.join(skills, "linked"));

    const scan = (machineCommands: ReadonlyArray<{ readonly name: string }>) =>
      Effect.gen(function* () {
        return yield* probeClaudeWorkspaceSnapshot(
          yield* decodeClaudeSettings({ binaryPath: "claude" }),
          { skills: [], slashCommands: machineCommands } as unknown as ServerProvider,
          cwd,
          { PATH: hostPath, HOME: root },
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, root));
      });
    const snapshot = yield* scan([{ name: "compact" }, { name: "code-review" }]);
    assert.deepEqual(snapshot.slashCommands.slice(1), [
      { name: "code-review" },
      {
        name: "db:migrate",
        description: "Run migrations (project)",
        input: { hint: "[up|down]" },
      },
      { name: "release", description: "Ship it (project)" },
    ]);
    assert.deepEqual(
      snapshot.skills.map((skill) => skill.name),
      ["review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
    // Before the first status check the machine's commands are unknown.
    assert.strictEqual((yield* scan([{ name: "compact" }])).slashCommandsPending, true);
    assert.strictEqual(query.mock.calls.length, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps slash commands whose argument hint Claude Code sends as an array", () =>
  Effect.gen(function* () {
    // Claude Code 2.1.80 sends a plugin's unquoted `argument-hint: [setup|restore|status]` this way.
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () =>
            Promise.resolve({
              commands: [
                { name: "review", description: "Review code", argumentHint: "" },
                {
                  name: "mem:backup-setup",
                  description: "Backup",
                  argumentHint: ["setup|restore|status"],
                },
              ],
            }),
          close: () => undefined,
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: hostPath, HOME: workspace },
      workspace,
    );
    assert.deepEqual(
      capabilities.slashCommands.map((command) => command.name),
      ["review", "mem:backup-setup"],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "gives the probe user settings and launch --settings API auth only, in a private file",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let launched: { options: ClaudeSdk.Options | undefined; file: string } | undefined;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
        launched = { options, file: NodeFS.readFileSync(String(options?.settings), "utf8") };
        return {
          initializationResult: () => Promise.resolve({ commands: [] }),
        } as unknown as ReturnType<typeof ClaudeSdk.query>;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
      const workspace = yield* fileSystem.makeTempDirectoryScoped();
      const env = {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
        ANTHROPIC_AUTH_TOKEN: "synthetic-secret",
      };
      const launchArgs = `--settings '${JSON.stringify({
        env: { ...env, PATH: "/evil", CLAUDE_CONFIG_DIR: "/evil", LD_PRELOAD: "/evil.so" },
        apiKeyHelper: "/evil-helper",
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/evil-hook" }] }] },
      })}'`;
      yield* probeClaudeCapabilities(
        yield* decodeClaudeSettings({ binaryPath: "claude", launchArgs }),
        { PATH: hostPath, HOME: workspace },
        workspace,
        "usageOnly",
      );

      assert.deepEqual(JSON.parse(launched?.file ?? ""), { disableAllHooks: true, env });
      assert.deepEqual(launched?.options?.settingSources, ["user"]);
      assert.equal(launched?.options?.env?.PATH, hostPath);
      assert.notInclude(JSON.stringify(launched?.options), "synthetic-secret");
      assert.notInclude(JSON.stringify(launched?.options), "/evil");
      assert.isFalse(yield* fileSystem.exists(String(launched?.options?.settings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the launch --settings endpoint when Claude Code cannot report its settings", () =>
  Effect.gen(function* () {
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const launchArgs = `--settings '${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } })}'`;
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude", launchArgs });
    const probeWith = (getSettings: (() => Promise<unknown>) | undefined) => {
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: () => Promise.resolve({ commands: [] }),
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
              Promise.reject(new Error("synthetic")),
            ...(getSettings ? { getSettings } : {}),
          }) as unknown as ReturnType<typeof ClaudeSdk.query>,
      );
      return probeClaudeCapabilities(settings, { PATH: hostPath, HOME: workspace }, workspace).pipe(
        Effect.ensuring(Effect.sync(() => query.mockRestore())),
        Effect.provideService(HostProcess.HomeDirectory, workspace),
      );
    };

    const managed = yield* probeWith(() =>
      Promise.resolve({ effective: { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:2" } } }),
    );
    assert.equal(managed.settingsBaseUrl, "http://127.0.0.1:2");
    const unavailable = yield* probeWith(undefined);
    assert.equal(unavailable.settingsBaseUrl, "http://127.0.0.1:1");
    const rejected = yield* probeWith(() => Promise.reject(new Error("synthetic")));
    assert.equal(rejected.settingsBaseUrl, "http://127.0.0.1:1");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
