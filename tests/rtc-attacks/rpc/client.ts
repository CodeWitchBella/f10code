// The production connection stack (supervisor, driver, resolver, RPC session, RTC dialer) for one paired device, on the
// harness's werift peer: what the web app runs, minus its HTTP bridge and UI.
import * as L from "../common/lib.ts";
import { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
// Client errors carry translated text.
await import(`${L.W}/packages/shared/src/testing/i18n.ts`);
const src = `${L.W}/packages/client-runtime/src`;
const at = (p: string) => import(`${src}/${p}.ts`);
const [
  Sup,
  Driver,
  Resolver,
  Session,
  Auth,
  Catalog,
  Model,
  Creds,
  Profiles,
  Caps,
  KeyStore,
  Connectivity,
  Wakeups,
] = await Promise.all(
  [
    "connection/supervisor",
    "connection/driver",
    "connection/resolver",
    "rpc/session",
    "authorization/service",
    "connection/catalog",
    "connection/model",
    "connection/credentialStore",
    "connection/profileStore",
    "platform/capabilities",
    "rtc/keyStore",
    "connection/connectivity",
    "connection/wakeups",
  ].map(at),
);

export interface Seen {
  at: number;
  phase: string;
  stage: string | null;
  attempt: number;
  generation: number;
  failure?: string;
}
const text = (e: any) =>
  e == null
    ? undefined
    : `${e._tag === "ConnectionBlockedError" ? "blocked" : "transient"}/${e.reason}: ${e.detail ?? e.message}`;

export const realClient = async (pairing: L.Pairing, actor: string) => {
  const connectionId = Catalog.rtcConnectionId(pairing.environmentId);
  const target = new Model.RtcConnectionTarget({
    environmentId: pairing.environmentId,
    label: "Env",
    connectionId,
  });
  const profile = new Catalog.RtcConnectionProfile({
    connectionId,
    environmentId: pairing.environmentId,
    label: "Env",
    rtc: pairing.pins,
  });
  const stored = new Map<string, any>([[connectionId, profile]]);
  const unused = () => Effect.die("unused");
  const base = Layer.mergeAll(
    L.httpFor(actor),
    L.peerLayer(),
    KeyStore.layerMemory([[connectionId, pairing.keys]]),
    Socket.layerWebSocketConstructorGlobal,
    Layer.succeed(Profiles.ConnectionProfileStore, {
      get: (id: string) => Effect.succeed(Option.fromNullishOr(stored.get(id))),
      put: (p: any) => Effect.sync(() => void stored.set(p.connectionId, p)),
      remove: (id: string) => Effect.sync(() => void stored.delete(id)),
      update: (id: string, f: any) =>
        Effect.sync(() => void (stored.has(id) && stored.set(id, f(stored.get(id))))),
    }),
    Layer.succeed(Creds.ConnectionCredentialStore, {
      get: () => Effect.succeedNone,
      put: () => Effect.void,
      remove: () => Effect.void,
    }),
    Layer.succeed(Caps.PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone }),
    // The apps leave these fields off; here they prove that allowed fields pass the route.
    Layer.succeed(Caps.AnalyticsDevice, { enabled: () => true, id: Effect.succeedNone }),
    Layer.succeed(Caps.ClientPresentation, {
      metadata: {
        label: actor,
        deviceType: "desktop",
        os: "Linux",
        surface: "web",
        appVersion: "9.9.9-prove",
      },
    }),
    Layer.succeed(Auth.RemoteEnvironmentAuthorization, {
      authorizeBearer: unused,
      authorizeDirectDpop: unused,
      authorizeDirectDpopHttp: unused,
      rememberCheckedDescriptor: () => Effect.void,
      renewDpopBeforeExpiry: unused,
    }),
    Layer.succeed(Connectivity.Connectivity, {
      status: Effect.succeed("online"),
      changes: Stream.never,
    }),
    Layer.succeed(Wakeups.ConnectionWakeups, { changes: Stream.never }),
  );
  // The web app's session options (apps/web/src/connection/runtime.ts).
  const options = {
    keybindingsOverridesOnly: true,
    sparseSettings: true,
    environmentThemes: true,
    usageLimitSources: true,
    hostPressure: true,
    usageLimitsCommand: true,
    providerCatalogsOnDemand: true,
    providerCatalogDigests: true,
    providerStatusDeltas: true,
    modelCapabilityProfiles: true,
    pingInterval: "10 seconds",
  };
  const driver = Driver.layer.pipe(
    Layer.provide(Layer.mergeAll(Resolver.layer, Session.layer(options))),
  );
  const scope = Effect.runSync(Scope.make());
  const services: any = await L.run(
    Layer.buildWithScope(driver.pipe(Layer.provideMerge(base)) as any, scope) as any,
  );
  const seen: Seen[] = [];
  const t0 = Date.now();
  const sup: any = await L.run(
    Effect.provideContext(
      Scope.provide(
        Sup.make(
          { target, profile: Option.some(profile), enabled: true },
          { initiallyDesired: true },
        ),
        scope,
      ),
      services,
    ) as any,
  );
  Effect.runFork(
    Scope.provide(
      Effect.forkScoped(
        Stream.runForEach(SubscriptionRef.changes(sup.state) as any, (s: any) =>
          Effect.sync(() => {
            seen.push({
              at: Date.now() - t0,
              phase: s.phase,
              stage: s.stage,
              attempt: s.attempt,
              generation: s.generation,
              ...(s.lastFailure ? { failure: text(s.lastFailure) } : {}),
            });
          }),
        ),
      ),
      scope,
    ) as any,
  );
  const phase = () =>
    (Effect.runSync(SubscriptionRef.get(sup.state) as any) as any).phase as string;
  const until = async (p: string, ms: number) => {
    const t = Date.now();
    while (phase() !== p && Date.now() - t < ms) await L.sleep(20);
    return phase() === p ? Date.now() - t : undefined;
  };
  const rpc = async (
    method: string,
    payload: unknown = {},
  ): Promise<{ ok: boolean; value?: any; error?: string }> => {
    const session: any = Effect.runSync(SubscriptionRef.get(sup.session) as any);
    if (Option.isNone(session)) return { ok: false, error: "no session" };
    const exit: any = await Effect.runPromise(
      Effect.exit(
        (session as any).value.client[method](payload).pipe(Effect.timeout("20 seconds")),
      ) as any,
    );
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
    const e: any = Option.getOrUndefined(Cause.findErrorOption((exit as any).cause));
    return {
      ok: false,
      error: e ? `${e._tag}: ${e.message}` : Cause.pretty((exit as any).cause).slice(0, 200),
    };
  };
  return {
    seen,
    t0,
    phase,
    until,
    rpc,
    sup,
    close: () => L.run(Scope.close(scope, Exit.void) as any),
  };
};
export const show = (seen: Seen[]) =>
  seen
    .map(
      (s) =>
        `${(s.at / 1000).toFixed(1)}s ${s.phase}${s.stage ? `/${s.stage}` : ""}#${s.attempt}${s.failure ? ` [${s.failure}]` : ""}`,
    )
    .join(" -> ");

/** A production dial whose socket is only watched: the close event the RPC layer would get. */
export const watched = async (pairing: L.Pairing, actor: string) => {
  const o = await L.prodDial(pairing, actor, { rpc: false });
  if (!o.ok) throw new Error(`dial failed: ${L.describeError(o.error)}`);
  const peer = o.value.peer;
  const ws = new DataChannelWebSocket(peer.channel);
  const got: { close?: { at: number; code: number; reason: string }; messages: string[] } = {
    messages: [],
  };
  ws.addEventListener(
    "close",
    (e: any) => (got.close = { at: Date.now(), code: e.code, reason: e.reason }),
  );
  ws.addEventListener("message", (e: any) => got.messages.push(String(e.data)));
  return { peer, ws, got };
};
export const waitFor = async (pred: () => boolean, ms: number) => {
  const t = Date.now();
  while (!pred() && Date.now() - t < ms) await L.sleep(10);
  return pred();
};
