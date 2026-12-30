import { describe, expect, it } from "vite-plus/test";

import { isTransportConnectionErrorMessage } from "./transport.ts";

describe("isTransportConnectionErrorMessage", () => {
  it("returns true for React Native disconnected socket errors", () => {
    expect(
      isTransportConnectionErrorMessage(
        "The operation couldn't be completed. Socket is not connected",
      ),
    ).toBe(true);
  });

  it("recognizes environment socket errors but not provider sign-in errors", () => {
    for (const sentence of [
      "Remote environment disconnected.",
      "Remote environment stopped responding.",
      "Remote environment could not establish a WebSocket connection.",
    ]) {
      expect(isTransportConnectionErrorMessage(sentence)).toBe(true);
    }
    expect(
      isTransportConnectionErrorMessage(
        "Your ChatGPT connection expired or was disconnected. Sign in again.",
      ),
    ).toBe(false);
  });
});
