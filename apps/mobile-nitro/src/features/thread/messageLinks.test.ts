import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { describe, expect, it } from "@effect/vitest";

import { messageLinkTarget, threadLinkRef, threadLoopback } from "./messageLinks.ts";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const ref = (environmentId: EnvironmentId, threadId: string): ScopedThreadRef => ({
  environmentId,
  threadId: ThreadId.make(threadId),
});
const known = (...refs: ReadonlyArray<ScopedThreadRef>) => ({
  has: (candidate: ScopedThreadRef) =>
    refs.some(
      (entry) =>
        entry.environmentId === candidate.environmentId && entry.threadId === candidate.threadId,
    ),
  refs: () => refs,
});

describe("messageLinkTarget", () => {
  it("opens a thread route on the environment's own server as a thread", () => {
    const origins = ["https://t3.example.com:8443/"];
    expect(
      messageLinkTarget("https://t3.example.com:8443/env-there/thread-1", "tunnel", origins),
    ).toMatchObject({ kind: "thread", link: { environmentId: there } });
    expect(
      messageLinkTarget("https://t3.example.com:8443/api/environment", "tunnel", origins).kind,
    ).toBe("web");
  });

  it("routes each kind of link a message can hold", () => {
    expect(
      [
        "t3-thread://v2/env-there/thread-1",
        "https://app.t3.codes/threads/env-there/thread-1",
        "https://github.com/pingdotgg/t3code/pull/49508",
        "//example.com/docs",
        "http://localhost:3000/page",
        "http://0.0.0.0:5173",
        "mailto:hello@example.com",
        "/repo/src/http.ts:42",
        "src/http.ts",
        "t3-settings://general",
        "/workflows?env=env-there&run=run-1",
        "/workflows?env=%20&run=run-1",
      ].map((href) => {
        const target = messageLinkTarget(href);
        return target.kind === "thread"
          ? `thread ${target.link.environmentId} ${target.link.threadId}`
          : target.kind === "file"
            ? `file ${target.path} ${target.line}`
            : target.kind === "workflowRun"
              ? `workflowRun ${target.run.environmentId} ${target.run.runId}`
              : target.kind === "none" || target.kind === "guest"
                ? target.kind
                : `${target.kind} ${target.url}`;
      }),
    ).toEqual([
      "thread env-there thread-1",
      "thread env-there thread-1",
      "web https://github.com/pingdotgg/t3code/pull/49508",
      "web https://example.com/docs",
      "loopback http://localhost:3000/page",
      "loopback http://localhost:5173/",
      "external mailto:hello@example.com",
      "file /repo/src/http.ts 42",
      "file src/http.ts undefined",
      "none",
      "workflowRun env-there run-1",
      "none",
    ]);
  });

  it("reaches the host's localhost only for a host thread, with the preview tunnel on", () => {
    const opens = (...thread: Parameters<typeof threadLoopback>) =>
      messageLinkTarget("http://localhost:3000/page", threadLoopback(...thread)).kind;
    expect(opens({}, false)).toBe("loopback");
    expect(opens({}, true)).toBe("web");
    // The phone's browser would open the phone's own port.
    expect(opens({ isolation: "vm" }, false)).toBe("guest");
    expect(opens({ isolation: "vm" }, true)).toBe("guest");
    expect(opens(undefined, false)).toBe("guest");
    expect(messageLinkTarget("//app.localhost:3000", "guest")).toEqual({
      kind: "guest",
      address: "app.localhost:3000",
    });
    expect(messageLinkTarget("https://example.com", "guest").kind).toBe("web");
  });
});

describe("threadLinkRef", () => {
  const v1 = { environmentId: null, threadId: ThreadId.make("thread-1") };

  it("opens a v2 link in the environment it names, known to this device or not", () => {
    expect(
      threadLinkRef({ environmentId: there, threadId: ThreadId.make("thread-1") }, here, known()),
    ).toEqual(ref(there, "thread-1"));
  });

  it("places a v1 link in the message's environment, else in the only one with that thread", () => {
    expect(threadLinkRef(v1, here, known(ref(here, "thread-1"), ref(there, "thread-1")))).toEqual(
      ref(here, "thread-1"),
    );
    expect(threadLinkRef(v1, here, known(ref(there, "thread-1")))).toEqual(ref(there, "thread-1"));
    expect(threadLinkRef(v1, here, known())).toEqual(ref(here, "thread-1"));
  });
});
