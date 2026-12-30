import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "In a new VM that a terminal made, the agent waits until the action on creation succeeds",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Prepared", messages: ["Start"] });
    const threadId = ThreadId.make(thread.threadId);
    const terminal = { threadId, terminalId: "allow" };
    const { cli } = makeState(T3_HOME);
    const send = (message: string, exitCode: number) =>
      runPromise(cli(["thread", "send", threadId, message, "--wait", "--json"], [exitCode]));

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.updateSettings"]({
          patch: {
            defaultProjectScripts: [
              {
                id: "prepare",
                name: "Prepare",
                command: "test -e ~/allow || exit 3",
                icon: "play",
                runOnWorktreeCreate: true,
                async: false,
              },
            ],
          },
        });
        yield* client["threads.deleteVm"]({ threadId });
        yield* client["terminal.open"]({ ...terminal, cwd: project });
      }).pipe(Effect.scoped),
    );
    await t3.open(thread);
    await send("Continue here", 1);
    const failure = screen
      .getByText("Prepare exited with code 3. Send a message to run it again.")
      .first();
    await expect(failure).toBeVisible({ timeout: 60_000 });
    await app.screenshot("action-failed");

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["terminal.write"]({ ...terminal, data: "touch ~/allow\r" });
      }).pipe(Effect.scoped),
    );
    await send("Try again", 0);
    await expect(screen.getByText("Try again", { exact: true })).toBeVisible();
    await app.screenshot("agent-started");
  },
);
