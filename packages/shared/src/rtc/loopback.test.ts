import { SPEECH_SYNTHESIS_AUDIO_PATH } from "@t3tools/contracts/readAloud";
import { describe, expect, it } from "@effect/vitest";

import { isLoopbackReadPath } from "./loopback.ts";

describe("isLoopbackReadPath", () => {
  it.each([
    "/api/assets/abc123/image.png",
    "/api/assets/abc123/file%20name.png?sig=xyz&exp=1",
    "/api/assets/abc123/Isabella's%20screenshot.png?sig=xyz",
    `${SPEECH_SYNTHESIS_AUDIO_PATH}?id=1&sig=xyz`,
  ])("forwards %s", (rest) => {
    expect(isLoopbackReadPath(rest)).toBe(true);
  });

  it.each([
    "/api/assets/../orchestration/dispatch",
    "/api/assets/%2e%2e/orchestration/x",
    "/api/assets/.%2E/projects",
    "/api/assets/..\\orchestration/x",
    "/api/assets/./../orchestration/x",
    "/api/assets/..",
    "/api/assets/x%2forchestration",
    "/api/assets/x%5Corchestration",
    "/api/assets//orchestration/x",
    "/api/assets/x\n/orchestration",
    "/api/assets/x?a='b'",
    "/api/assets/x#/../../orchestration",
    "//evil.example/api/assets/x",
    "api/assets/x",
    "/api/orchestration/dispatch",
    SPEECH_SYNTHESIS_AUDIO_PATH,
    `${SPEECH_SYNTHESIS_AUDIO_PATH}/../../orchestration?x`,
    `${SPEECH_SYNTHESIS_AUDIO_PATH}x?id=1`,
  ])("refuses %j", (rest) => {
    expect(isLoopbackReadPath(rest)).toBe(false);
  });
});
