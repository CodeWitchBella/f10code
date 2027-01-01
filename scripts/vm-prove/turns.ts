// oxlint-disable effecttsgo/global-fetch -- the upload is a plain request, as a browser makes it.
/** What `vm:prove:codex` and `vm:prove:acp` share: a project, turns in its VM threads, and the result. */
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  awaitSettledRun,
  connectClient,
  printTable,
  randomId,
  type startServer,
  type T3Client,
  VmProveServerError,
  VmProveVmUnavailableError,
} from "../vm-prove.ts";

interface Check {
  readonly probe: string;
  readonly name: string;
  readonly status: "pass" | "fail";
  readonly detail: string;
}
export const check = (probe: string, name: string, ok: boolean, detail: string): Check => ({
  probe,
  name,
  status: ok ? "pass" : "fail",
  detail,
});

export const replyOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.findLast((item) => item.type === "assistant_message")?.text ?? "(none)";
export const errorsOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : []));
export const summary = (projection: OrchestrationV2ThreadProjection) =>
  [
    `runs: ${projection.runs.map(({ status }) => status).join(", ")}`,
    `reply: ${replyOf(projection).slice(0, 400).replaceAll("\n", " ")}`,
    ...errorsOf(projection).map((message) => `error: ${message}`),
  ].join("; ");

export const awaitHibernated = (
  client: T3Client,
  threadId: ThreadId,
  duration: "25 seconds" | "1 minute" = "1 minute",
) =>
  client.subscribeVmState({ threadId }).pipe(
    Stream.filter((state) => state.status === "stopped" && state.hibernated === true),
    Stream.runHead,
    Effect.map(Option.isSome),
    Effect.timeoutOrElse({ duration, orElse: () => Effect.succeed(false) }),
  );

export const send = Effect.fn("vmProve.send")(function* (
  client: T3Client,
  threadId: ThreadId,
  text: string,
  attachments: ReadonlyArray<ChatAttachment> = [],
) {
  const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
  const id = yield* randomId;
  yield* client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text,
    attachments,
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  return yield* awaitSettledRun(
    client,
    threadId,
    Math.max(0, ...projection.runs.map(({ ordinal }) => ordinal)) + 1,
  );
});

type ProofServer = Effect.Success<ReturnType<typeof startServer>>;

/** Signs in to `server`, for as long as the scope. */
export const openClient = (server: ProofServer) =>
  connectClient(
    server,
    server
      .cli(["auth", "session", "issue", "--token-only", "--label", "vm-prove"])
      .pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout.trim())
            : Effect.fail(
                new VmProveServerError({ problem: "session-token", cause: result.stderr }),
              ),
        ),
      ),
  );

/** A client of `server`, and the project that the threads are for. */
export const openProject = Effect.fn("vmProve.openProject")(function* (
  server: ProofServer,
  workspaceRoot: string,
) {
  const client = yield* openClient(server);
  const config = yield* client["server.getConfig"]({});
  if (config.vmAvailability?.available !== true) {
    return yield* new VmProveVmUnavailableError({ reason: config.vmAvailability?.reason });
  }
  const projectId = ProjectId.make(yield* randomId);
  yield* client["projects.mutate"]({
    type: "project.create",
    commandId: CommandId.make(yield* randomId),
    projectId,
    title: "vm-prove",
    workspaceRoot,
  });
  return { client, projectId };
});

/** A new thread in a VM of its own, once its first turn has ended. */
export const launchVmThread = Effect.fn("vmProve.launchVmThread")(function* (
  { client, projectId }: { readonly client: T3Client; readonly projectId: ProjectId },
  text: string,
  {
    instanceId,
    model,
    generateTitle = false,
    runtimeMode = "full-access",
  }: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly generateTitle?: boolean;
    readonly runtimeMode?: RuntimeMode;
  },
) {
  const threadId = ThreadId.make(yield* randomId);
  yield* client["orchestration.launchThread"]({
    commandId: CommandId.make(yield* randomId),
    threadId,
    projectId,
    title: "vm:prove",
    generateTitle,
    modelSelection: { instanceId, model },
    runtimeMode,
    interactionMode: "default",
    workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
    initialMessage: { text, attachments: [] },
  });
  return { threadId, projection: yield* awaitSettledRun(client, threadId) };
});

const post = async (url: URL, type: string, body: Buffer<ArrayBuffer>) => {
  const response = await fetch(url, { method: "POST", headers: { "content-type": type }, body });
  if (!response.ok) throw new Error(`An upload was refused: ${response.status}`);
};

type UploadedFile =
  | { readonly type: "file"; readonly name: string; readonly mimeType: string }
  | { readonly type: "image"; readonly name: string; readonly mimeType: "image/png" };

export const uploadFile = Effect.fn("vmProve.uploadFile")(function* (
  client: T3Client,
  origin: string,
  file: UploadedFile,
  data: Buffer<ArrayBuffer>,
) {
  const sized = { ...file, sizeBytes: data.length };
  const { attachmentId, relativeUrl } = yield* client["attachments.createUploadUrl"](sized);
  yield* Effect.promise(() => post(new URL(relativeUrl, origin), file.mimeType, data));
  return { ...sized, id: attachmentId } as ChatAttachment;
});

export interface ProofRun {
  readonly checks: Array<Check>;
  /** From its first turn on: what stops the proof later is a failure of it. */
  probing: boolean;
}

/** Prints what `prove` found, and exits like `vm:prove --strict`. */
export const reportProof = Effect.fn("vmProve.reportProof")(function* <E, R>(
  name: string,
  prove: (run: ProofRun) => Effect.Effect<void, E, R>,
) {
  const run: ProofRun = { checks: [], probing: false };
  const stoppedBy = yield* prove(run).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) => Effect.succeed(Cause.pretty(cause)),
    ),
  );
  const failed = run.checks.filter(({ status }) => status === "fail").length;
  if (run.checks.length > 0) yield* Console.log(`\n${printTable(run.checks)}\n`);
  yield* Console.log(
    typeof stoppedBy === "string"
      ? `${name} stopped: ${stoppedBy}`
      : `${name} ${failed === 0 ? "passed" : "FAILED"} (${run.checks.length - failed} checks passed, ${failed} failed).`,
  );
  process.exitCode =
    failed > 0 || (run.probing && typeof stoppedBy === "string")
      ? 1
      : stoppedBy === undefined
        ? 0
        : 2;
});
