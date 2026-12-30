/**
 * Asking the user for a credential from inside a VM. Any process in the guest can ask, as any of
 * the VM's threads and at any rate, so whether a card opens is decided here, and checked again when
 * the user answers it. The answer goes to `VmGivenCredentials`, for one host of that VM.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import {
  isVmRequestedHeaderName,
  threadVmId,
  VM_CREDENTIAL_PASSWORD_FIELD,
  VM_CREDENTIAL_USER_FIELD,
  vmNetworkCredentialProblem,
  type VmNetworkCredential,
  type VmRequestedCredential,
} from "@t3tools/contracts/vm";
import { vmCredentialObstacle } from "@t3tools/shared/vmAccess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { accessNow } from "./VmAccess.ts";
import { VmBranches } from "./VmBranches.ts";
import * as VmCards from "./VmCards.ts";
import { VmGivenCredentials } from "./VmGivenCredentials.ts";
import { vmIdOf, vmTreeOf } from "./VmMembers.ts";

const VALUE_MAX_LENGTH = 8_192;
/** What Node sends in a header; a user name and password are encoded, so they may hold more. */
const HEADER_TEXT = /^[\t\x20-\x7e\x80-\xff]*$/u;

export class VmCredentialRefusedError extends Schema.TaggedError<VmCredentialRefusedError>()(
  "VmCredentialRefusedError",
  {
    reason: Schema.Literals([
      "blocked",
      "turned-off",
      "git-host",
      "open",
      "rate",
      "declined",
      "unavailable",
    ]),
    host: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const { host } = this;
    switch (this.reason) {
      case "blocked":
        return `Not asked: this VM may not reach ${host}, so a credential would be of no use. If the work needs it, tell the user, who can allow the host under Network in this thread's VM access. Ask again once they have.`;
      case "turned-off":
        return `Not asked: the user turned off the credential for ${host} in this VM. If the work needs it, tell the user, who can turn it on under Credentials in this thread's VM access.`;
      case "git-host":
        return `Not asked: ${host} is the project's Git host, and T3 Code already signs in there for you. Fetch and push with the \`origin\` remote. For anything else there, tell the user what you need.`;
      case "open":
        return "Not asked: this VM already waits for the user's answer about another request. Ask again once that is answered.";
      case "rate":
        return `Not asked: this VM's agents and their tasks asked the user ${VmCards.VM_CARDS_PER_WINDOW} times within the last hour, the most allowed. Say in your reply what you need, and go on without it.`;
      case "declined":
        return `Not asked: the user declined a credential for ${host}, and hasn't written since. Say what's blocked and go on without it.`;
      case "unavailable":
        return "Not asked: T3 Code couldn't read what this VM may reach. Try again.";
    }
  }
}

const isRefusal = Schema.is(VmCredentialRefusedError);

type CardStatus = "saved" | "declined" | "cancelled" | "timed_out";

export class VmCredentials extends Context.Reference<{
  /**
   * Opens `card` when the VM may ask about `host` now. "already-there" without a card when it has a
   * credential for it.
   */
  readonly ask: <E, R>(
    thread: OrchestrationV2AppThread,
    host: string,
    card: Effect.Effect<CardStatus, E, R>,
  ) => Effect.Effect<CardStatus | "already-there", E | VmCredentialRefusedError, R>;
  /** Gives a thread's VM what the user entered in a card, by field; `undefined` is a lone value. */
  readonly give: (input: {
    readonly threadId: ThreadId;
    readonly asked: VmRequestedCredential;
    readonly values: ReadonlyArray<readonly [field: string | undefined, value: string]>;
  }) => Effect.Effect<void, SecretRequestError>;
  /** Remembers that the user declined, whether or not whoever asked still waits. */
  readonly declined: (threadId: ThreadId, host: string) => Effect.Effect<void, SecretRequestError>;
  /** Takes back what `give` gave for a card that turned out to be closed. */
  readonly takeBack: (threadId: ThreadId, host: string) => Effect.Effect<void>;
}>("t3/vm/VmCredentials", {
  // Fails closed, like the VM runtime.
  defaultValue: () => ({
    ask: (_thread, host) =>
      Effect.fail(new VmCredentialRefusedError({ reason: "unavailable", host })),
    give: () => Effect.fail(new SecretRequestError({ reason: "store_failed" })),
    declined: () => Effect.void,
    takeBack: () => Effect.void,
  }),
}) {}

const credentialOf = (
  { scheme, name }: VmRequestedCredential,
  values: ReadonlyArray<readonly [string | undefined, string]>,
): VmNetworkCredential => {
  const entered = new Map(values);
  const user = name ?? entered.get(VM_CREDENTIAL_USER_FIELD);
  return {
    scheme,
    ...(user === undefined ? {} : { name: user }),
    value: entered.get(undefined) ?? entered.get(VM_CREDENTIAL_PASSWORD_FIELD) ?? "",
  };
};

const canBeSent = (credential: VmNetworkCredential) =>
  credential.value !== "" &&
  credential.value.length <= VALUE_MAX_LENGTH &&
  (credential.name ?? "").length <= 256 &&
  (credential.scheme === "basic" || HEADER_TEXT.test(credential.value)) &&
  (credential.scheme !== "header" || isVmRequestedHeaderName(credential.name ?? "")) &&
  vmNetworkCredentialProblem(credential) === null;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const branches = yield* VmBranches;
  const given = yield* VmGivenCredentials;
  const cards = yield* VmCards.VmCards;
  const declinedTopic = (host: string) => `credential:${host}`;

  const obstacleFor = Effect.fn("VmCredentials.obstacleFor")(
    function* (threadId: ThreadId, host: string) {
      const access = yield* accessNow(threadId);
      return access === undefined ? "blocked" : vmCredentialObstacle(access, host);
    },
    Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
    Effect.provideService(VmGivenCredentials, given),
  );

  const check = Effect.fn("VmCredentials.check")(
    function* (thread: OrchestrationV2AppThread, host: string) {
      const refuse = (reason: VmCredentialRefusedError["reason"]) =>
        new VmCredentialRefusedError({ reason, host });
      const obstacle = yield* obstacleFor(thread.id, host);
      if (obstacle === "given" || obstacle === "in-settings") return undefined;
      if (obstacle !== undefined) return yield* refuse(obstacle);
      const project = yield* projects.get(thread.projectId);
      if (
        Option.isSome(project) &&
        (yield* branches.remoteHosts(project.value.workspaceRoot)).includes(host)
      ) {
        return yield* refuse("git-host");
      }
      const vmId = threadVmId(thread);
      const tree = yield* vmTreeOf(vmId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      );
      const declined = yield* cards
        .stillDeclined(tree, declinedTopic(host), VmCards.VM_CARD_WINDOW)
        .pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections));
      if (declined) return yield* refuse("declined");
      return { vmId, root: tree.root };
    },
    (effect, _thread, host) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isRefusal(cause)
            ? cause
            : new VmCredentialRefusedError({ reason: "unavailable", host, cause }),
        ),
      ),
  );

  return {
    ask: Effect.fn("VmCredentials.ask")(function* (thread, host, card) {
      const vm = yield* check(thread, host);
      if (vm === undefined) return "already-there" as const;
      return yield* Effect.acquireUseRelease(
        cards
          .take(vm)
          .pipe(Effect.mapError(({ reason }) => new VmCredentialRefusedError({ reason, host }))),
        () => card,
        () => cards.release(vm.vmId),
      );
    }),

    declined: Effect.fn("VmCredentials.declined")(
      function* (threadId, host) {
        const { root } = yield* vmTreeOf(yield* vmIdOf(threadId));
        yield* cards.decline(root, declinedTopic(host));
      },
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })),
    ),

    give: Effect.fn("VmCredentials.give")(function* ({ threadId, asked, values }) {
      // A deleted thread's record still tells its access, but its VM may be gone.
      const thread = yield* projections
        .findThread(threadId)
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
      if (thread === null || thread.deletedAt !== null) {
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
      const obstacle = yield* obstacleFor(threadId, asked.host).pipe(
        Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })),
      );
      if (obstacle !== undefined) {
        return yield* new SecretRequestError({
          reason: obstacle === "blocked" ? "vm_host_blocked" : "vm_credential_exists",
        });
      }
      const credential = credentialOf(asked, values);
      if (!canBeSent(credential)) {
        return yield* new SecretRequestError({ reason: "vm_credential_invalid" });
      }
      const added = yield* vmIdOf(threadId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.flatMap((vmId) => given.give(vmId, { host: asked.host, credential })),
        Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
      );
      if (!added) return yield* new SecretRequestError({ reason: "vm_credential_exists" });
    }),

    takeBack: Effect.fn("VmCredentials.takeBack")(function (threadId, host) {
      return vmIdOf(threadId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.flatMap((vmId) => given.remove(vmId, [host])),
        Effect.catch((cause) =>
          Effect.logWarning("Could not take back a credential given to a VM.", { threadId, cause }),
        ),
      );
    }),
  } satisfies Context.Service.Shape<typeof VmCredentials>;
});

// Layers memoize by reference, so every kind of card counts in the same place.
export const layer = Layer.effect(VmCredentials, make).pipe(Layer.provide(VmCards.layer));
