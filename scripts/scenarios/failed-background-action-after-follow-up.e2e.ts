import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A follow-up does not hide a later failure of the action on creation",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.updateSettings"]({
          patch: {
            defaultProjectScripts: [
              {
                id: "prepare-demo",
                name: "Prepare demo",
                command: "until test -e ~/go-on; do sleep 0.2; done; exit 1",
                icon: "play",
                runOnWorktreeCreate: true,
                async: true,
              },
            ],
          },
        });
      }).pipe(Effect.scoped),
    );
    const thread = await t3.thread({
      project,
      title: "Demo review",
      messages: ["Review the demo", "Check the demo again"],
    });
    const threadId = ThreadId.make(thread.threadId);
    await t3.open(thread);
    await screen
      .getByText("Check the demo again", { exact: true })
      .last()
      .waitFor({ timeout: 60_000 });

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const terminal = { threadId, terminalId: "go-on" };
        yield* client["terminal.open"]({ ...terminal, cwd: project });
        yield* client["terminal.write"]({ ...terminal, data: "touch ~/go-on\r" });
        yield* client.subscribeWorktreeSetup({ threadId }).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.phase === "done" &&
              snapshot.stages.some(
                (stage) => stage.id === "setup-script" && stage.status === "failed",
              ),
          ),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("15 seconds")),
    );
    await app.screenshot("action-failed-after-follow-up");
    await expect(screen.getByText("VM ready, action failed", { exact: true })).toBeVisible();
  },
);
