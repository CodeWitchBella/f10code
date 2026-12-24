import { describe, expect, it } from "@effect/vitest";

import {
  hostedWebAppUrl,
  isHostedWebAppUrl,
  installerCommand,
  mentionsUpstream,
  withProductName,
} from "./distribution.ts";

describe("withProductName", () => {
  it.each([
    ["Notices used by T3 Code.", "Notices used by F10 Code."],
    ["Der T3-Code-Server läuft.", "Der F10-Code-Server läuft."],
    ["Or run `t3 up --lan`.", "Or run `f10 up --lan`."],
    ['"t3 pair"', '"f10 pair"'],
    ["to run `t3`.", "to run `f10`."],
    // A template literal's source escapes its backticks.
    ["to run \\`t3\\`.", "to run \\`f10\\`."],
  ])("renames %j", (text, renamed) => {
    expect(withProductName(text)).toBe(renamed);
    expect(mentionsUpstream(text)).toBe(true);
  });

  it.each(["t3code://pair", "~/.t3/userdata", "`t3code`", "`t3?`"])("leaves %j alone", (text) => {
    expect(withProductName(text)).toBe(text);
    expect(mentionsUpstream(text)).toBe(false);
  });
});

describe("hostedWebAppUrl", () => {
  it.each([
    ["0.1.16-nightly.20261223.980", "https://nightly.f10code.app/app"],
    ["0.1.16-f10.940", "https://f10code.app/app"],
    ["0.1.16", "https://f10code.app/app"],
  ])("opens %s's pairing links in its own track's web app", (version, url) => {
    expect(hostedWebAppUrl(version)).toBe(url);
    expect(isHostedWebAppUrl(url)).toBe(true);
  });

  it.each(["https://f10code.app.example.com/app", "https://f10.example.com", ""])(
    "does not take %j for the F10 team's",
    (url) => expect(isHostedWebAppUrl(url)).toBe(false),
  );
});

describe("installerCommand", () => {
  it.each(["0.1.16-f10.900", "0.1.16-nightly.20261222.655"])("pins release %s", (version) => {
    expect(installerCommand(version)).toBe(
      `curl -fsSL https://dl.f10code.app/install.sh | T3CODE_VERSION=${version} sh`,
    );
  });

  it.each([
    "0.1.16",
    "0",
    "0.1.16-f10.900; reboot",
    "0.1.16-f10.$(reboot)",
    "0.1.16-f10.900\n",
    "x\n0.1.16-f10.900",
    "0.1.16-f10.٣",
  ])("keeps %j out of the shell", (version) => {
    expect(installerCommand(version)).toBe("curl -fsSL https://dl.f10code.app/install.sh | sh");
  });

  it("names no version older than the gateway's own", () => {
    const pins = (version: string, own: string) =>
      installerCommand(version, own).includes("T3CODE_VERSION=");
    expect(pins("0.1.9-f10.900", "0.1.10-f10.1")).toBe(false);
    expect(pins("0.1.9-nightly.20270101.9", "0.1.9-nightly.20270102.1")).toBe(false);
    expect(pins("0.1.10-f10.1", "0.1.10-f10.1")).toBe(true);
    expect(pins("0.1.10-f10.1", "0.1.10-nightly.20270102.900")).toBe(true);
    expect(pins("0.1.9-f10.900", "build-0123456789ab")).toBe(true);
  });
});
