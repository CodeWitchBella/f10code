import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { vmWorkspaceCwd } from "@t3tools/contracts/vm";
import { expect } from "e2e";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { addSshRemote, SSH_ORIGIN } from "./ssh-remote.ts";
import { makeState, requireVm, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Automatic routing keeps a base branch just created on the destination machine",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await requireVm();
    const repository = {
      ...SSH_ORIGIN,
      "t3.json": JSON.stringify({ defaultThreadEnvMode: "worktree" }),
    };
    const source = await t3.project("demo", repository);
    await addSshRemote(source);
    await runPromise(
      run("git", ["push", "--quiet", `${source}-upstream.git`, "HEAD:refs/heads/release"], {
        cwd: source,
      }),
    );
    const configure = (home: string, origin: string) =>
      runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(home, origin);
            yield* client["server.updateSettings"]({
              patch: { automaticGitFetchInterval: Duration.zero },
            });
          }),
        ),
      );
    await configure(T3_HOME, app.baseUrl ?? "");
    const second = makeState(SECOND_HOME);
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await configure(SECOND_HOME, host);
      const destination = await second.state.project("demo", repository);
      const git = (...args: string[]) => runPromise(run("git", args, { cwd: destination }));
      await git("branch", "-m", "destination-base");
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(`${destination}/diverged.txt`, "diverged"),
        ),
      );
      await git("add", "diverged.txt");
      await git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Destination diverged",
      );
      await addSshRemote(destination, "destination-base");
      await runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(SECOND_HOME, host);
            const refs = yield* client["vcs.listRefs"]({ cwd: destination });
            if (!refs.refs.some((ref) => ref.name === "destination-base")) {
              throw new Error("The destination checkout was missing from the initial snapshot.");
            }
          }),
        ),
      );

      await t3.open();
      await screen
        .getByRole("combobox", /^Branch: (From )?main/)
        .first()
        .tap();
      // A chosen base goes along; without a choice the other machine's default branch replaces it.
      await screen.getByRole("option", "release", { exact: true }).tap();
      const draftPath = new URL(await browser.url()).pathname;
      await app.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();

      await screen.getByRole("switch", "Automatically balance load").tap();
      await screen.getByRole("button", /^Load balancing/).tap();
      const preferences = screen.getByRole("combobox", "Scenario load preference");
      const setPreference = async (side: "first" | "last", value: string) => {
        await preferences[side]().tap();
        await screen.getByRole("option", value, { exact: true }).tap();
      };
      await setPreference("last", "Manual only");

      await app.open(draftPath);
      await screen
        .getByRole("combobox", "Run on")
        .getByText("Auto balance", { exact: true })
        .waitFor();
      await screen
        .getByRole("combobox", /^Branch: (From )?release/)
        .first()
        .waitFor();

      await app.open("/settings/connections");
      await screen.getByRole("button", /^Load balancing/).tap();
      await setPreference("last", "Normal");
      await setPreference("first", "Manual only");
      await git("push", "--quiet", `${destination}-upstream.git`, "HEAD^:refs/heads/release");

      await app.open(draftPath);
      await screen
        .getByRole("combobox", /^Branch: (From )?release/)
        .first()
        .waitFor();
      await screen.getByRole("textbox").fill("Plan the next change");
      await screen.getByRole("button", "Submit message").tap();
      await expect.poll(() => browser.url()).not.toContain("/draft/");
      const threadId = ThreadId.make(new URL(await browser.url()).pathname.split("/").at(-1) ?? "");
      const readGuest = (file: string) =>
        runPromise(
          Effect.gen(function* () {
            const client = yield* rpcClient(SECOND_HOME, host);
            const read = yield* client["projects.readFile"]({
              cwd: vmWorkspaceCwd(threadId),
              relativePath: file,
              allowMissing: true,
            });
            return read.contents;
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => undefined),
          ),
        );
      await expect.poll(() => readGuest("t3.json"), { timeout: 60_000 }).toContain("worktree");
      // The guest has the default branch's files until the thread's branch is checked out.
      await expect.poll(() => readGuest("diverged.txt"), { timeout: 60_000 }).toBe("");
      await app.screenshot("vm-after-automatic-routing");
    } finally {
      await server.stop();
    }
  },
);
