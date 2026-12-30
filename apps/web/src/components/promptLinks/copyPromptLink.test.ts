import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { composerPromptLink, promptLinkFor } from "./copyPromptLink";

describe("prompt links", () => {
  // A prompt link opens on a hosted app; upstream's would receive the prompt text.
  it("offers none in F10 Code, which has no hosted app", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    useComposerDraftStore.getState().setPrompt(target, "Why does the login flow fail?");

    expect(promptLinkFor("Why does the login flow fail?")).toBeNull();
    for (const withContext of [false, true]) {
      expect(
        composerPromptLink({
          target,
          project: undefined,
          providers: [],
          threadModelSelection: null,
          threadStarted: false,
          withContext,
        }),
      ).toBeNull();
    }
  });
});
