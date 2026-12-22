import { assert, describe, it } from "@effect/vitest";
import type { SshHostKeyTrust } from "@t3tools/ssh/hostKey";
import type { RemoteSetupProposal } from "@t3tools/ssh/pairing";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { makeConfirmSetup, remoteSetupDialog } from "./remoteSetupDialog.ts";

const copied = (value: string) => ({ value, copied: true });

const proposal = (
  connection: Partial<RemoteSetupProposal["connection"]> = {},
  trust: SshHostKeyTrust = "unlisted",
): RemoteSetupProposal => ({
  connection: {
    alias: "devbox",
    hostname: "devbox.example",
    username: "me",
    port: null,
    ...connection,
  },
  plan: {
    expectedConfig: "",
    values: new Map(),
    ntfyUrl: { ...copied("https://ntfy.example.org/"), replaces: "x".repeat(500) },
    ntfyToken: "copied",
    topicPrefix: copied("team"),
    webAppUrl: { value: "y".repeat(500), copied: false },
    stunUrl: copied("stun:stun.example.org:3478"),
  },
  copies: true,
  hostKey: { type: "ED25519", fingerprint: "SHA256:key", trust },
});

const CANCEL = 0;
const COPY = 1;

describe("the question before a server is set up over SSH", () => {
  it.effect("agrees only to the second button, and waits longer after each Cancel", () => {
    const answers: Array<number | "fails"> = [CANCEL, COPY, "fails", CANCEL, CANCEL, COPY];
    const shown: Electron.MessageBoxOptions[] = [];
    return Effect.gen(function* () {
      const confirm = yield* makeConfirmSetup;
      const ask = (alias = "devbox") => confirm(proposal({ alias }));
      const paused = (retryAfterSeconds: number) => ({
        type: "setup-paused" as const,
        retryAfterSeconds,
      });

      assert.deepEqual(yield* ask(), { type: "setup-cancelled" });
      assert.deepEqual(yield* ask(), paused(10));
      // Another name for the host is no way around it.
      assert.deepEqual(yield* ask("other"), paused(10));
      yield* TestClock.adjust("10 seconds");
      assert.isNull(yield* ask());

      for (const [seconds] of [[10], [30], [120]] as const) {
        assert.deepEqual(yield* ask(), { type: "setup-cancelled" });
        assert.deepEqual(yield* ask(), paused(seconds));
        yield* TestClock.adjust(`${seconds} seconds`);
      }
      assert.isNull(yield* ask());

      assert.lengthOf(shown, 6);
      for (const options of shown) {
        assert.deepEqual([options.defaultId, options.cancelId], [CANCEL, CANCEL]);
        assert.deepEqual(options.buttons, ["Cancel", "Copy settings and turn on"]);
      }
    }).pipe(
      Effect.provideService(ElectronDialog.ElectronDialog, {
        showMessageBox: (options: Electron.MessageBoxOptions) => {
          shown.push(options);
          const answer = answers.shift();
          return typeof answer === "number"
            ? Effect.succeed({ response: answer, checkboxChecked: false })
            : Effect.fail("no display");
        },
      } as unknown as ElectronDialog.ElectronDialog["Service"]),
      Effect.provideService(ElectronWindow.ElectronWindow, {
        currentMainOrFirst: Effect.succeedNone,
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
    );
  });

  it("keeps every line short and visible whatever the names are", () => {
    for (const hostile of [
      "devbox" + " ".repeat(3000) + "x",
      "\u3164\u2800".repeat(500) + "x",
      "a\nHost key: ED25519 SHA256:fake (trusted by this computer)",
      "\u202e" + "b".repeat(3000),
      "e" + "\u0301".repeat(3000),
    ]) {
      const { options } = remoteSetupDialog(
        proposal({ alias: hostile, hostname: `${hostile}.example`, username: hostile }),
      );
      const lines = [options.message, ...(options.detail ?? "").split("\n")];
      assert.lengthOf(lines, 14);
      assert.isBelow(Math.max(...lines.map((line) => line.length)), 260);
      assert.notMatch(lines.join(""), /\s{2}|[\p{C}\u2800\u3164]|\p{M}{3}/u);
      assert.equal(
        lines.findIndex((line) => line.startsWith("Host key: ")),
        4,
      );
      assert.include(options.detail, "ntfy server: https://ntfy.example.org/ (copied");
    }
  });

  it("warns about a key known_hosts contradicts", () => {
    const shown = (trust: SshHostKeyTrust) => remoteSetupDialog(proposal({}, trust)).options;
    assert.include(shown("trusted").detail, "SHA256:key (trusted by this computer)");
    assert.include(shown("authority").detail, "certificate authority");
    for (const [trust, text] of [
      ["different", "WARNING: this computer's known_hosts has a different key"],
      ["revoked", "WARNING: this computer's known_hosts marks this key as revoked"],
    ] as const) {
      assert.include(shown(trust).detail, text);
      assert.equal(shown(trust).type, "warning");
    }
    for (const trust of ["unlisted", "other-type"] as const) {
      assert.notInclude(shown(trust).detail, "WARNING");
      assert.include(shown(trust).detail, "with the server's real key");
    }
  });
});
