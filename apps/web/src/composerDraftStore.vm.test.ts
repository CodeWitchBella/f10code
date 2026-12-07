import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  checkoutPullRequestUrlToLink,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
  DraftId,
} from "./composerDraftStore";

function resetComposerDraftStore() {
  useComposerDraftStore.setState({
    rewindingThreadKeys: new Set(),
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    backgroundSubmissionThreadKeys: {},
    promotedDraftRedirects: {},
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
}

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");

describe("composerDraftStore checkout pull request", () => {
  const projectId = ProjectId.make("project-checkout");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-other"));
  const threadId = ThreadId.make("thread-checkout");
  const draftId = DraftId.make("draft-checkout");
  const url = "https://github.com/acme/widgets/pull/42";
  const checkout = { url, branch: "feature/pr-42" };

  beforeEach(() => {
    resetComposerDraftStore();
  });

  const store = () => useComposerDraftStore.getState();
  const toLink = () => checkoutPullRequestUrlToLink(store().getDraftSession(draftId));

  it("is dropped when cleared or when the draft moves to another project", () => {
    store().setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: checkout.branch,
      checkoutPullRequest: checkout,
    });
    store().setDraftThreadContext(draftId, { checkoutPullRequest: null });
    expect(store().getDraftSession(draftId)?.checkoutPullRequest).toBeUndefined();

    store().setDraftThreadContext(draftId, {
      checkoutPullRequest: checkout,
      worktreeRepositories: ["/work/api"],
      isolation: "vm",
    });
    // An unrelated change keeps the repository choice; an empty choice is still a choice.
    store().setDraftThreadContext(draftId, { envMode: "worktree" });
    expect(store().getDraftSession(draftId)?.worktreeRepositories).toEqual(["/work/api"]);
    expect(store().getDraftSession(draftId)?.isolation).toBe("vm");
    store().setDraftThreadContext(draftId, { worktreeRepositories: [] });
    expect(store().getDraftSession(draftId)?.worktreeRepositories).toEqual([]);

    store().setDraftThreadContext(draftId, { projectRef: otherProjectRef });
    expect(store().getDraftSession(draftId)?.checkoutPullRequest).toBeUndefined();
    expect(store().getDraftSession(draftId)?.worktreeRepositories).toBeUndefined();
    // Another project may have no VM support, so the choice is made again there.
    expect(store().getDraftSession(draftId)?.isolation).toBeUndefined();

    store().setDraftThreadContext(draftId, { isolation: "vm" });
    store().setDraftThreadContext(draftId, { isolation: null });
    expect(store().getDraftSession(draftId)).not.toHaveProperty("isolation");
  });

  it("persists the pull request and still restores drafts saved without one", async () => {
    vi.useFakeTimers();
    try {
      await useComposerDraftStore.persist.clearStorage();
      const legacyDraftId = DraftId.make("draft-before-checkout-links");
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      const persistedDraftThread = (id: ThreadId) => ({
        threadId: id,
        environmentId: TEST_ENVIRONMENT_ID,
        projectId,
        logicalProjectKey: scopedProjectKey(projectRef),
        createdAt: "2026-08-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: checkout.branch,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        promotedTo: null,
      });
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 9,
        state: {
          draftsByThreadKey: {},
          draftThreadsByThreadKey: {
            [draftId]: {
              ...persistedDraftThread(threadId),
              checkoutPullRequest: checkout,
              worktreeRepositories: ["/work/api"],
              isolation: "vm",
            },
            [legacyDraftId]: persistedDraftThread(ThreadId.make("thread-legacy")),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {
            [scopedProjectKey(projectRef)]: draftId,
          },
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(toLink()).toBe(url);
      const legacy = store().getDraftSession(legacyDraftId);
      expect(legacy).toMatchObject({ branch: checkout.branch });
      expect(checkoutPullRequestUrlToLink(legacy)).toBeNull();
      expect(
        partializeComposerDraftStoreState(store()).draftThreadsByThreadKey[draftId],
      ).toMatchObject({
        checkoutPullRequest: checkout,
        worktreeRepositories: ["/work/api"],
        isolation: "vm",
      });
      expect(legacy).not.toHaveProperty("worktreeRepositories");
      expect(legacy).not.toHaveProperty("isolation");
    } finally {
      await useComposerDraftStore.persist.clearStorage();
      vi.useRealTimers();
      resetComposerDraftStore();
    }
  });
});
