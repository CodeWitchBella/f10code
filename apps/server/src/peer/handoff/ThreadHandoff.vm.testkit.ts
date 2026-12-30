import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { type CapturedTurn } from "../../../testkit/CapturingCodexAdapter.ts";
import { linkTo } from "../PeerLinks.testkit.ts";
import {
  box,
  layerTestHost,
  makeLaptop,
  makeRepos,
  modelSelection,
  serveBox,
  threadId,
} from "./ThreadHandoff.test.ts";

it.live.each([
  { kind: "a VM thread", isolation: "vm", reason: "A VM thread's work is in its VM" },
  { kind: "an old host thread", isolation: undefined, reason: "runs agents only in VMs" },
] as const)(
  "$kind stays on its machine: no destination is offered and a move is refused",
  ({ isolation, reason }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(
          laptopRepo,
          turns,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
        );
        yield* linkTo(a.links, b, "full-access");
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:create:stays"),
          threadId,
          projectId: ProjectId.make("project:laptop"),
          title: "Stays here",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "t3code/vm-thread",
          worktreePath: null,
          ...(isolation === undefined ? {} : { isolation }),
        });

        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          {
            environmentId: box.environmentId,
            projectId: null,
            reason: expect.stringContaining(reason),
          },
        ]);
        const refused = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(refused.message).toContain(reason);
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
