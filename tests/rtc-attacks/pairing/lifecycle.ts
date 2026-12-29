// Replace and Remove on the production onboarding, registry and connection stack (werift peer), against a real gateway.
// EXPECT=revokes: a new client and a new gateway. EXPECT=ignored: either half is older, so Replace leaves the old session.
import * as L from "../common/lib.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
const at = (p: string) => import(`${L.W}/packages/client-runtime/${p}.ts`);
await import(`${L.W}/packages/shared/src/testing/i18n.ts`);
const [Registry, Onboarding, Driver, Resolver, Session, Auth, Caps, KeyStore, Fake] =
  await Promise.all(
    [
      "src/connection/registry",
      "src/connection/onboarding",
      "src/connection/driver",
      "src/connection/resolver",
      "src/rpc/session",
      "src/authorization/service",
      "src/platform/capabilities",
      "src/rtc/keyStore",
      "testkit/FakePlatform",
    ].map(at),
  );
const REVOKES = process.env.EXPECT !== "ignored";
const OLD_CLIENT = process.env.CLIENT === "old";
let failures = 0;
const check = (name: string, ok: boolean, seen: string) => {
  if (!ok) failures++;
  console.log(`${name} | ${seen} | ${ok ? "PASS" : "FAIL"}`);
};
const waitFor = async (pred: () => boolean, ms: number) => {
  const t = Date.now();
  while (!pred() && Date.now() - t < ms) await L.sleep(25);
  return pred();
};
const sync = (e: any): any => Effect.runSync(e);
const ids = () => L.devices("a").clientSessions.map((s) => s.sessionId);
const log = new L.ServerLog("a", `${L.H}/servers/server-a.log`);
const linkFor = async () => {
  const link = L.mintLink("a", ["--ttl", "10m"]);
  await L.subscribed("a");
  return link;
};

/** One browser profile: `tab()` opens another registry over the same storage and keys. */
const profile = async (actor: string) => {
  const platform: any = await L.run(Fake.makeFakePlatform());
  const scope = Effect.runSync(Scope.make());
  const keys: any = await L.run(Layer.buildWithScope(KeyStore.layerMemory(), scope) as any);
  const unused = () => Effect.die("unused");
  const tab = async () => {
    const base = Layer.mergeAll(
      platform.makeLayer(),
      Layer.succeedContext(keys),
      L.httpFor(actor),
      L.peerLayer(),
      Socket.layerWebSocketConstructorGlobal,
      Layer.succeed(Caps.ClientPresentation, {
        metadata: { label: actor, deviceType: "desktop", os: "Linux", surface: "web" },
      } as any),
      Layer.succeed(Caps.PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone } as any),
      Layer.succeed(Auth.RemoteEnvironmentAuthorization, {
        authorizeBearer: unused,
        authorizeDirectDpop: unused,
        authorizeDirectDpopHttp: unused,
        rememberCheckedDescriptor: () => Effect.void,
        renewDpopBeforeExpiry: unused,
      } as any),
    );
    const driver = Driver.layer.pipe(
      Layer.provide(Layer.mergeAll(Resolver.layer, Session.layer({ pingInterval: "10 seconds" }))),
    );
    const all = Onboarding.layer.pipe(
      Layer.provideMerge(Registry.layer),
      Layer.provideMerge(driver),
      Layer.provideMerge(base),
    );
    const services: any = await L.run(Layer.buildWithScope(all as any, scope) as any);
    // Pairing reads the peer factory and key store from its caller's context.
    const withServices = (service: any) =>
      new Proxy(service, {
        get: (o, k) => {
          const v = o[k];
          return typeof v === "function"
            ? (...args: any[]) => {
                const r = v(...args);
                return Effect.isEffect(r) ? Effect.provideContext(r as any, services) : r;
              }
            : v;
        },
      });
    const registry: any = withServices(Context.get(services, Registry.EnvironmentRegistry as any));
    const onboarding: any = withServices(
      Context.get(services, Onboarding.ConnectionOnboarding as any),
    );
    const timeline: string[] = [];
    await L.run(registry.start);
    const env = () => [...sync(SubscriptionRef.get(registry.entries)).keys()][0];
    const state = () => sync(registry.state(env()));
    const connected = (ms = 25_000) =>
      waitFor(() => {
        try {
          return state().phase === "connected";
        } catch {
          return false;
        }
      }, ms);
    const own = async () => {
      const session: any = await L.run(
        registry.run(
          env(),
          Effect.flatMap(SupTag as any, (s: any) => SubscriptionRef.get(s.session)),
        ) as any,
      );
      return ((await L.run((session as any).value.client["auth.getSession"]({}))) as any)
        .sessionId as string;
    };
    return { registry, onboarding, env, state, connected, own, timeline };
  };
  return {
    tab,
    keys: Context.get(keys, KeyStore.RtcClientKeyStore as any) as any,
    close: () => L.run(Scope.close(scope, Exit.void) as any),
  };
};
const SupTag = (await at("src/connection/supervisor")).EnvironmentSupervisor;
const proxyServer = await L.startProxy();
await L.subscribed("a");

// ---- how long a CLI link takes to pair, with no wait between minting and pairing
const times: number[] = [];
for (let i = 0; i < 3; i++) {
  const p = await profile(`timed-${i}`);
  const t = await p.tab();
  const t0 = Date.now();
  const link = L.mintLink("a", ["--ttl", "10m"]);
  await L.run(t.onboarding.registerRtcPairing({ pairingLink: link }));
  const paired = Date.now() - t0;
  await t.connected();
  times.push(paired);
  console.log(`   link printed + paired ${paired} ms, connected ${Date.now() - t0} ms`);
  await p.close();
}
check(
  "a CLI link pairs within 8 s",
  times.every((t) => t < 8_000),
  times.join(", ") + " ms",
);

// ---- Replace, with a second tab open
{
  const p = await profile("laptop");
  const a = await p.tab();
  await L.run(a.onboarding.registerRtcPairing({ pairingLink: await linkFor() }));
  await a.connected();
  const b = await p.tab();
  await b.connected();
  const old = await a.own();
  const oldKeys = Option.getOrThrow(
    (await L.run(
      p.keys.get(`rtc:${a.env()}`).pipe(Effect.orElseSucceed(() => Option.none())),
    )) as any,
  ) as any;
  log.start();
  await L.run(
    a.onboarding.registerRtcPairing({ pairingLink: await linkFor(), replaceRtcPairing: true }),
  );
  await waitFor(() => {
    const s = ids();
    return !REVOKES || !s.includes(old);
  }, 20_000);
  await a.connected();
  const now = await a.own();
  check(
    REVOKES ? "Replace ends the old session" : "Replace leaves the old session (one half is older)",
    now !== old && ids().includes(now) && ids().includes(old) !== REVOKES,
    `old listed ${ids().includes(old)}, new listed ${ids().includes(now)}; log: ${/revoked .*replaced by.*/.exec(log.fresh())?.[0]?.replace(/[A-Za-z0-9_-]{20,}/g, "<id>") ?? "no replacement"}`,
  );
  if (REVOKES) {
    const ok = await waitFor(
      () => b.state().phase === "connected" && b.state().generation > 1,
      30_000,
    );
    check(
      "the other tab goes on with the new pairing",
      ok && (await b.own()) === now,
      `phase ${b.state().phase}, generation ${b.state().generation}`,
    );
  }
  void oldKeys;
  await p.close();
}

if (!OLD_CLIENT) {
  // ---- proofs that must do nothing (the store's unit test has the full table)
  const pairReplacing = async (actor: string, replaces: any) => {
    const link = await linkFor();
    const { parseRtcPairingLink } = await import("@t3tools/shared/rtc/pairingLink");
    return L.run(
      Effect.gen(function* () {
        const keys = yield* L.D.generateKeys;
        return yield* L.D.pair({
          link: parseRtcPairingLink(link),
          keys,
          query: L.QUERY,
          label: actor,
          replaces,
        });
      }).pipe(Effect.provide(Layer.mergeAll(L.httpFor(actor), L.peerLayer()))) as any,
    ) as Promise<L.Pairing>;
  };
  const victim = await pairReplacing("victim", undefined);
  await L.prodDial(victim, "victim", { rpc: false });
  const victimId = L.sessionOf("a", "victim")!;
  const mallory: any = await L.keys();
  log.start();
  const forged = await pairReplacing("forger", { ...mallory, kid: victim.keys.kid });
  const d = await L.prodDial(forged, "forger", { rpc: false });
  await L.sleep(500);
  check(
    "a forged proof pairs and ends nothing",
    d.ok && ids().includes(victimId),
    `dial ${d.ok}; victim listed ${ids().includes(victimId)}; log says so: ${/did not prove/.test(log.fresh())}`,
  );
  if (REVOKES) {
    const honest = await pairReplacing("victim-2", victim.keys);
    await L.sleep(1_000);
    check(
      "pairing alone ends nothing",
      ids().includes(victimId),
      `victim listed ${ids().includes(victimId)} before the new one connects`,
    );
    await L.prodDial(honest, "victim-2", { rpc: false });
    await waitFor(() => !ids().includes(victimId), 5_000);
    const gone = await L.prodDial(victim, "victim", { rpc: false });
    check(
      "the first connection ends it, and the old key is refused",
      !ids().includes(victimId) && !gone.ok,
      gone.ok ? "dialed" : L.describeError(gone.error),
    );
    // Several tries to replace one session: the one that connects ends it and the earlier try, never the later one.
    const first = await pairReplacing("many", undefined);
    await L.prodDial(first, "many", { rpc: false });
    const tries: L.Pairing[] = [];
    const listed = [L.sessionOf("a", "many")!];
    for (let i = 1; i <= 3; i++) {
      tries.push(await pairReplacing(`many-${i}`, first.keys));
      await L.subscribed("a");
      listed.push(L.sessionOf("a", `many-${i}`)!);
    }
    const seen = () => listed.map((id) => (ids().includes(id) ? "listed" : "ended")).join(", ");
    const before = seen();
    await L.prodDial(tries[1]!, "many-2", { rpc: false });
    await waitFor(() => !ids().includes(listed[1]!), 5_000);
    const after = seen();
    const last = await L.prodDial(tries[2]!, "many-3", { rpc: false });
    await L.sleep(500);
    check(
      "the try that connects ends the old session and the earlier try only",
      before === "listed, listed, listed, listed" && after === "ended, ended, listed, listed",
      `${before} -> ${after}`,
    );
    check(
      "a later try can still connect and ends no device that has",
      last.ok && seen() === after,
      `dial ${last.ok}; ${seen()}`,
    );
  }

  // ---- Remove environment
  const outcomes: string[] = [];
  for (let i = 0; i < 5; i++) {
    const p = await profile(`removed-${i}`);
    const t = await p.tab();
    await L.run(t.onboarding.registerRtcPairing({ pairingLink: await linkFor() }));
    await t.connected();
    const id = await t.own();
    if (i === 0) {
      await L.run(t.registry.setEnabled(t.env(), false));
      await L.sleep(1_000);
      check("switching off ends nothing", ids().includes(id), `listed ${ids().includes(id)}`);
      await L.run(t.registry.setEnabled(t.env(), true));
      await t.connected();
    }
    const t0 = Date.now();
    const outcome = await L.run(t.registry.remove(t.env()));
    const ms = Date.now() - t0;
    outcomes.push(`${outcome} in ${ms} ms, listed ${ids().includes(id)}`);
    await p.close();
  }
  check(
    "Remove environment ends its session on the host",
    outcomes.every((o) => o.startsWith("ended") && o.endsWith("false")),
    outcomes.join("; "),
  );

  const p = await profile("cut-off");
  const t = await p.tab();
  await L.run(t.onboarding.registerRtcPairing({ pairingLink: await linkFor() }));
  await t.connected();
  const id = await t.own();
  const pid = L.pidOf("a");
  process.kill(pid, "SIGSTOP");
  const t0 = Date.now();
  let outcome: unknown;
  try {
    outcome = await L.run(t.registry.remove(t.env()));
  } finally {
    process.kill(pid, "SIGCONT");
  }
  const ms = Date.now() - t0;
  await L.sleep(1_500);
  check(
    "Remove from a host that stopped answering is quick and says so",
    outcome === "left" && ms < 4_500 && t.env() === undefined,
    `${outcome} in ${ms} ms; listed on the host after it woke: ${ids().includes(id)}`,
  );
  await p.close();
}
for (const pc of L.weriftPeers) pc.close().catch(() => undefined);
proxyServer.close();
proxyServer.closeAllConnections?.();
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
