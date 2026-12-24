import { describe, expect, it } from "vite-plus/test";

import { neededApk } from "./needed-apk";

const release = {
  version: "2.7.0",
  versionCode: 11,
  runtimeVersion: "b",
  url: "https://dl.f10code.app/android/apk/f10code-11-arm64.apk",
};
const installed = { versionCode: "10", runtimeVersion: "a" };

describe("neededApk", () => {
  it.each([
    ["a newer build with another runtime", release, true],
    [
      "a newer build that over-the-air updates can reach",
      { ...release, runtimeVersion: "a" },
      false,
    ],
    ["the installed build", { ...release, versionCode: 10 }, false],
  ])("%s", (_name, latest, needed) => {
    expect(neededApk(latest, installed) !== null).toBe(needed);
  });

  it.each([
    "https://example.com/android/apk/a.apk",
    "https://dl.f10code.app.example.com/android/apk/a.apk",
    "https://dl.f10code.app/android/apk/../../deps/a.apk",
    "https://dl.f10code.app/android/apk/%2e%2e/a.apk",
    "https://dl.f10code.app/releases/a.apk",
  ])("refuses %s", (url) => {
    expect(() => neededApk({ ...release, url }, installed)).toThrow();
  });
});
