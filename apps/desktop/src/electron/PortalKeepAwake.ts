// oxlint-disable effecttsgo/node-builtin-import -- Unique portal request tokens at the D-Bus boundary.
import * as NodeCrypto from "node:crypto";
import {
  Message,
  MessageFlag,
  MessageType,
  Variant,
  sessionBus,
  type MessageBus,
  type MessageLike,
} from "dbus-next";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { m } from "../i18n/messages.ts";

const PORTAL = "org.freedesktop.portal.Desktop";
const PATH = "/org/freedesktop/portal/desktop";
const INHIBIT = "org.freedesktop.portal.Inhibit";
const REQUEST = "org.freedesktop.portal.Request";
const DBUS = "org.freedesktop.DBus";
const SUSPEND = 4;
const RELEASED = 0;

class PortalInhibitError extends Schema.TaggedError<PortalInhibitError>()("PortalInhibitError", {
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `The desktop portal's sleep inhibitor failed: ${this.reason}`;
  }
}

/**
 * Keeps the computer awake for the Flatpak's server, which is fenced off the session bus. Electron's
 * `powerSaveBlocker` can't: it asks GNOME's and KDE's own services, which the sandbox doesn't reach.
 */
export class PortalKeepAwake extends Context.Service<
  PortalKeepAwake,
  {
    readonly set: (held: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/PortalKeepAwake") {}

/** Holds the inhibitor until interrupted. The portal also drops it when this connection ends. */
const holdInhibitor = Effect.fn("PortalKeepAwake.holdInhibitor")(function* (
  connect: () => MessageBus,
) {
  const lost = yield* Deferred.make<never, PortalInhibitError>();
  const lose = (reason: string, cause?: unknown) =>
    Deferred.doneUnsafe(
      lost,
      Effect.fail(new PortalInhibitError({ reason, ...(cause === undefined ? {} : { cause }) })),
    );
  let requests: string | undefined;
  const bus = yield* Effect.acquireRelease(
    Effect.try({
      try: connect,
      catch: (cause) => new PortalInhibitError({ reason: "no session bus", cause }),
    }),
    (bus) => Effect.sync(() => bus.disconnect()),
  );
  bus.on("error", (cause: unknown) => lose("the session bus connection failed", cause));
  bus.on("message", (message: Message) => {
    if (message.type !== MessageType.SIGNAL) return;
    if (message.interface === DBUS && message.member === "NameOwnerChanged") {
      if (message.body[0] === PORTAL && message.body[1] !== "") lose("the portal restarted");
    } else if (
      message.interface === REQUEST &&
      message.member === "Response" &&
      requests !== undefined &&
      message.path.startsWith(requests) &&
      message.body[0] !== RELEASED
    ) {
      lose(`the desktop answered ${String(message.body[0])}`);
    }
  });
  const call = (message: MessageLike) =>
    Effect.tryPromise({
      try: () => bus.call(new Message(message)),
      catch: (cause) =>
        new PortalInhibitError({ reason: `${String(message.member)} was refused`, cause }),
    }).pipe(Effect.raceFirst(Deferred.await(lost)));
  const watch = (rule: string) =>
    call({
      destination: DBUS,
      path: "/org/freedesktop/DBus",
      interface: DBUS,
      member: "AddMatch",
      signature: "s",
      body: [rule],
    });

  const watched = yield* watch(
    `type='signal',sender='${DBUS}',interface='${DBUS}',member='NameOwnerChanged',arg0='${PORTAL}'`,
  );
  requests = `${PATH}/request/${watched?.destination.slice(1).replaceAll(".", "_")}/`;
  yield* watch(
    `type='signal',interface='${REQUEST}',member='Response',path_namespace='${requests.slice(0, -1)}'`,
  );
  const request = `${requests}f10_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      try {
        bus.send(
          new Message({
            destination: PORTAL,
            path: request,
            interface: REQUEST,
            member: "Close",
            flags: MessageFlag.NO_REPLY_EXPECTED,
          }),
        );
      } catch {
        // A broken connection has released it already.
      }
    }),
  );
  yield* call({
    destination: PORTAL,
    path: PATH,
    interface: INHIBIT,
    member: "Inhibit",
    signature: "sua{sv}",
    body: [
      "",
      SUSPEND,
      {
        handle_token: new Variant("s", request.slice(requests.length)),
        reason: new Variant("s", m(msg("Agents are working"))),
      },
    ],
  });
  yield* Effect.logInfo("keep-awake holding the portal's sleep inhibitor");
  yield* Effect.addFinalizer(() =>
    Effect.logInfo("keep-awake released the portal's sleep inhibitor"),
  );
  return yield* Deferred.await(lost);
}, Effect.scoped);

// A desktop without an Inhibit portal must not be asked, or warn, constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);

/** @public */
export const makeWith = Effect.fn("PortalKeepAwake.make")(function* (connect: () => MessageBus) {
  const holding = yield* FiberHandle.make<void>();
  const hold = holdInhibitor(connect).pipe(
    Effect.tapError((error) =>
      Effect.logWarning(error.message, ...(error.cause === undefined ? [] : [error.cause])),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- the inhibitor must come back while agents work; the capped backoff runs until the hold is released
    Effect.retry(backoff),
    Effect.ignore,
  );
  return PortalKeepAwake.of({
    set: Effect.fn("PortalKeepAwake.set")(function* (held) {
      if (held) yield* FiberHandle.run(holding, hold, { onlyIfMissing: true });
      else yield* FiberHandle.clear(holding);
    }),
  });
});

export const layer = Layer.effect(
  PortalKeepAwake,
  makeWith(() => sessionBus()),
);
