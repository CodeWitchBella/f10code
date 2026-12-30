import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A workflow run closed from its question opens again",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(`${T3_HOME}/workflows/closed-tab-report.ts`, { force: true });
            if (previous === undefined) return;
            const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({ patch: { workflowsEnabled: previous } });
          }).pipe(Effect.scoped),
        ),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(
          path.join(directory, "closed-tab-report.ts"),
          `export default T3.workflow("closed-tab-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { 
            yield* T3.title("Quarterly report");
            yield* T3.ask("publish", { title: "Publish the report?", choices: ["Publish", "Hold"] });
          }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", "closed-tab-report", "--key", "one"]);
      }).pipe(Effect.scoped),
    );

    await t3.open("/workflows");
    const question = screen.getByRole("heading", "Publish the report?", { exact: true }).first();
    const run = screen.getByRole("region", "The run", { exact: true });
    await question.waitFor();
    await screen.getByRole("button", /^Open run/).tap();
    await expect(run.getByText("Quarterly report", { exact: false }).first()).toBeVisible();

    await browser.keyboard.press("Escape");
    await run.waitFor({ state: "hidden" });
    await expect(question).toBeVisible();
    await browser.forward();
    await app.screenshot("after-going-forward");
    await expect(run.getByText("Quarterly report", { exact: false }).first()).toBeVisible();

    await browser.keyboard.press("o");
    await run.waitFor({ state: "hidden" });
    await browser.keyboard.press("o");
    await expect(run.getByText("Quarterly report", { exact: false }).first()).toBeVisible();
    await app.screenshot("reopened-after-close-shortcut");
  },
);
