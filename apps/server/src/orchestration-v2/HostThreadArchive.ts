import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { HostThreads } from "../hostThreads.ts";
import * as Orchestrator from "./Orchestrator.ts";

const COMMAND_PREFIX = "host-thread-archive:";

/**
 * Archives every host thread once: nothing can run in one, and the archive keeps it readable. The
 * accepted receipt is the record that it happened, so a thread the user unarchives stays out, and
 * a start that was interrupted continues with the rest.
 */
export const archiveHostThreads = Effect.fn("HostThreadArchive.archiveHostThreads")(function* () {
  if (yield* HostThreads) return { archived: 0, left: 0 };
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;

  // Children first: a thread whose delegated tasks still run refuses to be archived.
  const pending = sql<{ readonly thread_id: string }>`
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.archived_at IS NULL
      AND thread.deleted_at IS NULL
      AND COALESCE(json_extract(thread.payload_json, '$.isolation'), 'host') <> 'vm'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_command_receipts AS receipt
        WHERE receipt.aggregate_kind = 'thread'
          AND receipt.aggregate_id = thread.thread_id
          AND receipt.status = 'accepted'
          AND substr(receipt.command_id, 1, ${COMMAND_PREFIX.length}) = ${COMMAND_PREFIX}
      )
    ORDER BY json_extract(thread.payload_json, '$.lineage.parentThreadId') IS NULL,
      thread.created_at DESC
  `;

  const archive = Effect.fn("HostThreadArchive.archive")(function* (threadId: ThreadId) {
    // A refused command id stays refused, so each attempt has its own.
    const attempt = yield* random.uuidV4();
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make(`${COMMAND_PREFIX}${threadId}:${attempt}`),
      threadId,
    });
  });

  let archived = 0;
  for (const { thread_id } of yield* pending) {
    const threadId = ThreadId.make(thread_id);
    archived += yield* archive(threadId).pipe(
      Effect.as(1),
      Effect.catch((cause) =>
        Effect.logWarning("Could not archive a host thread; the next start tries again", {
          threadId,
          cause,
        }).pipe(Effect.as(0)),
      ),
    );
  }
  return { archived, left: (yield* pending).length };
});
