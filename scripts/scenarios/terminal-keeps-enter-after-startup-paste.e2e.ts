/// <reference lib="dom" />
import { expect } from "e2e";

import { openStartingShell, readGuestFile, test, WEB } from "./t3.ts";

const LINE = `echo ${"x".repeat(5_000)}`;

const PROBE = String.raw`import { watchFile, writeFileSync } from "node:fs";
const file = (name) => new URL(name, import.meta.url);
let pending = "";
let answered = false;
let earlyEnter = false;
let raw = false;
let editorRequested = false;
const startLineEditor = () => {
  if (raw || !editorRequested) return;
  process.stdin.setRawMode(true);
  raw = true;
  process.stdout.write("\r\nLine editor ready\r\n");
};
const finish = (result) => {
  process.stdout.write("\r\n" + result + "\r\n", () => writeFileSync(file("result"), result));
};
process.stdin.on("data", (chunk) => {
  pending += chunk.toString();
  let end;
  while ((end = pending.search(/[\r\n]/)) >= 0) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (!answered && line === "y") {
      answered = true;
      writeFileSync(file("answered"), "yes");
      process.stdout.write("\r\nStarting line editor...\r\n");
    } else if (answered && !raw && line === "") {
      earlyEnter = true;
      // Enter already reached the canonical PTY, so the race happened; start the editor now.
      startLineEditor();
    } else if (raw && line === ${JSON.stringify(LINE)}) {
      finish("Pasted command submitted");
    }
  }
  if (raw && earlyEnter && pending === ${JSON.stringify(LINE)}) {
    finish("Pasted command still waiting for Enter");
  }
});
process.stdout.write("Continue startup? [y/n] ");
watchFile(file("start-line-editor"), { interval: 50 }, (current) => {
  if (current.size === 0) return;
  editorRequested = true;
  if (earlyEnter) startLineEditor();
  // A server that holds Enter never delivers it while canonical; give both inputs time to arrive.
  else setTimeout(startLineEditor, 5_000);
});
`;

test(
  "Enter submits a command pasted while the terminal is starting its line editor",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const cwd = await t3.project("demo", { "startup.mjs": PROBE });
    const thread = await t3.thread({ project: cwd, title: "Startup paste", messages: ["hello"] });
    const read = (name: string) => readGuestFile(app.baseUrl ?? "", thread, name);
    const helper = await openStartingShell(app.baseUrl ?? "", thread, "node startup.mjs");
    await t3.open(thread);
    await screen.getByRole("button", "Toggle terminal drawer").tap();
    await screen.getByText("Terminal 1", { exact: true }).tap();
    const terminal = screen.getByLabel("Terminal input");
    await expect
      .poll(async () => {
        if (await read("answered")) return "yes";
        await terminal.focus();
        await browser.keyboard.type("y");
        await browser.keyboard.press("Enter");
        return read("answered");
      })
      .toBe("yes");

    await browser.evaluate((text) => {
      const input = document.querySelector('[aria-label="Terminal input"]');
      if (!input) throw new Error("No terminal input");
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      input.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      return null;
    }, LINE);
    await browser.keyboard.press("Enter");
    await helper("echo ready > start-line-editor");

    await expect.poll(() => read("result")).not.toBe("");
    await app.screenshot("startup-paste-enter");
    expect(await read("result")).toBe("Pasted command submitted");
  },
);
