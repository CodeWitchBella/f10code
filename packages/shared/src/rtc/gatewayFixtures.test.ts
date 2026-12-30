// Fixtures shared with the Rust gateway (gateway/tests/vectors.rs), both directions. Regenerate
// with F10_WRITE_GATEWAY_FIXTURES=1, this test first (the Rust fixture reuses its keys), then
// `cargo test -p f10-gateway --test vectors`.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads and writes committed fixture files synchronously
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isAllowedRtcServiceUrl,
  isRtcHostPort,
  RtcDeviceLabel,
  rtcStunUrlProblem,
} from "@t3tools/contracts/rtc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { formatRtcPairingLink, parseRtcPairingLink } from "./pairingLink.ts";
import {
  compressPublicKey,
  decodeFrameBody,
  encodeFrameBody,
  importRtcKeys,
  generateRtcKeys,
  exportRtcKeys,
  openVerified,
  pinnedKeysFromLink,
  randomId,
  replacementProof,
  type RtcPrivateKeyJwks,
  sealMessage,
} from "./protocol.ts";

const FIXTURES = new URL("../../../../nix/f10-rtc-native/gateway/tests/fixtures/", import.meta.url);
const TS_FIXTURE = new URL("signaling-ts.json", FIXTURES);
const RUST_FIXTURE = new URL("signaling-rust.json", FIXTURES);
const WRITE = process.env.F10_WRITE_GATEWAY_FIXTURES === "1";

const ENV = EnvironmentId.make("6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b");
const CODE = "23456789ABCD";
const NOW = 1_800_000_000_000;
const SDP = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";
const WEB_APP_URL = "https://F10.example.com:443/app";

interface TsFixture {
  readonly about: string;
  readonly env: string;
  readonly now: number;
  readonly code: string;
  readonly keys: { readonly environment: RtcPrivateKeyJwks; readonly client: RtcPrivateKeyJwks };
  readonly previousClient: RtcPrivateKeyJwks;
  readonly frames: { readonly pairOffer: string; readonly offer: string };
  readonly link: {
    readonly webAppUrl: string;
    readonly fragment: Record<string, string>;
    readonly url: string;
  };
}

interface RustFixture {
  readonly env: string;
  readonly now: number;
  readonly code: string;
  readonly keys: { readonly environment: RtcPrivateKeyJwks; readonly client: RtcPrivateKeyJwks };
  readonly offerNonce: string;
  readonly frames: Record<"pairAnswer" | "pairRefusal" | "answer" | "revoked", string>;
  readonly link: {
    readonly webAppUrl: string;
    readonly fragment: Record<string, string>;
    readonly url: string;
  };
  readonly guestLink: { readonly shareId: string; readonly url: string };
  readonly labels: ReadonlyArray<{ readonly input: string; readonly label: string | null }>;
  readonly serviceUrls: ReadonlyArray<{ readonly input: string; readonly href: string | null }>;
  readonly stunUrls: ReadonlyArray<{ readonly input: string; readonly problem: string | null }>;
  readonly hostPorts: ReadonlyArray<{ readonly input: string; readonly ok: boolean }>;
}

const readJson = <A>(url: URL): A => JSON.parse(NodeFS.readFileSync(url, "utf8")) as A;
const frameOf = (body: string) => Option.getOrThrow(decodeFrameBody(body));
const decodeLabel = Schema.decodeUnknownOption(RtcDeviceLabel);

const writeTsFixture = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  const env = yield* generateRtcKeys({ extractable: true });
  const client = yield* generateRtcKeys({ extractable: true });
  const previous = yield* generateRtcKeys({ extractable: true });
  const pinned = Option.getOrThrow(
    pinnedKeysFromLink({
      sig: Option.getOrThrow(compressPublicKey(env.publicKeys.sig)),
      kem: Option.getOrThrow(compressPublicKey(env.publicKeys.kem)),
    }),
  );
  const base = { v: 1 as const, env: ENV, kid: client.kid, iat: NOW, sdp: SDP };
  const pairOffer = yield* sealMessage({
    payload: {
      ...base,
      typ: "pair-offer",
      nonce: randomId(),
      reply: `f10-reply-${randomId()}`,
      query: "orchestrationProtocol=3&clientSurface=web",
      keys: client.publicKeys,
      label: "Pixel 9",
      prev: yield* replacementProof({
        old: previous,
        environmentId: ENV,
        environmentKid: env.kid,
        newKid: client.kid,
      }),
    },
    sender: client,
    recipient: pinned,
    pairingCode: CODE,
  });
  const offer = yield* sealMessage({
    payload: {
      ...base,
      typ: "offer",
      nonce: randomId(),
      reply: `f10-reply-${randomId()}`,
      query: "",
    },
    sender: client,
    recipient: env.publicKeys,
  });
  const fragment = {
    token: CODE,
    env: ENV,
    sig: Option.getOrThrow(compressPublicKey(env.publicKeys.sig)),
    kem: Option.getOrThrow(compressPublicKey(env.publicKeys.kem)),
    nt: "https://ntfy.example.com",
    mb: `f10-in-test-${randomId()}`,
  };
  const fixture: TsFixture = {
    about:
      "Written by packages/shared/src/rtc/gatewayFixtures.test.ts; read by gateway/tests/vectors.rs.",
    env: ENV,
    now: NOW,
    code: CODE,
    keys: { environment: yield* exportRtcKeys(env), client: yield* exportRtcKeys(client) },
    previousClient: yield* exportRtcKeys(previous),
    frames: { pairOffer: yield* encodeFrameBody(pairOffer), offer: yield* encodeFrameBody(offer) },
    link: {
      webAppUrl: WEB_APP_URL,
      fragment,
      url: Option.getOrThrow(formatRtcPairingLink(WEB_APP_URL, fragment)),
    },
  };
  NodeFS.writeFileSync(TS_FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
});

describe("gateway fixtures", () => {
  it.effect.skipIf(!WRITE)("writes the TS-sealed fixture", () => writeTsFixture);

  it.effect("the TS-sealed fixture still opens in TS", () =>
    Effect.gen(function* () {
      const fixture = readJson<TsFixture>(TS_FIXTURE);
      yield* TestClock.setTime(fixture.now);
      const env = yield* importRtcKeys(fixture.keys.environment);
      const client = yield* importRtcKeys(fixture.keys.client);
      const pairOffer = yield* openVerified({
        frame: frameOf(fixture.frames.pairOffer),
        environmentId: fixture.env,
        typ: "pair-offer",
        recipient: env.kem,
        pairingCode: fixture.code,
      });
      assert.deepStrictEqual(pairOffer.keys, client.publicKeys);
      yield* openVerified({
        frame: frameOf(fixture.frames.offer),
        environmentId: fixture.env,
        typ: "offer",
        recipient: env.kem,
        signer: client.publicKeys,
      });
      assert.strictEqual(
        Option.getOrThrow(
          formatRtcPairingLink(fixture.link.webAppUrl, fixture.link.fragment as never),
        ),
        fixture.link.url,
      );
    }),
  );

  it.effect("opens the gateway's answers and refusals", () =>
    Effect.gen(function* () {
      const fixture = readJson<RustFixture>(RUST_FIXTURE);
      yield* TestClock.setTime(fixture.now);
      const env = yield* importRtcKeys(fixture.keys.environment);
      const client = yield* importRtcKeys(fixture.keys.client);
      const pinned = Option.getOrThrow(
        pinnedKeysFromLink({
          sig: Option.getOrThrow(compressPublicKey(env.publicKeys.sig)),
          kem: Option.getOrThrow(compressPublicKey(env.publicKeys.kem)),
        }),
      );
      const common = { environmentId: fixture.env, recipient: client.kem };

      const pairAnswer = yield* openVerified({
        ...common,
        frame: frameOf(fixture.frames.pairAnswer),
        typ: "pair-answer",
        pairingCode: fixture.code,
        signer: pinned,
      });
      assert.strictEqual(pairAnswer.re, fixture.offerNonce);
      assert.strictEqual(pairAnswer.kid, env.kid);
      assert.ok("keys" in pairAnswer && "mb" in pairAnswer);
      assert.deepStrictEqual(pairAnswer.keys, env.publicKeys);
      assert.strictEqual(pairAnswer.name, "Žluťoučký server");
      assert.strictEqual(pairAnswer.stun, "stun:stun.example.org:3478");

      const pairRefusal = yield* openVerified({
        ...common,
        frame: frameOf(fixture.frames.pairRefusal),
        typ: "pair-answer",
        pairingCode: fixture.code,
        signer: pinned,
      });
      assert.ok("error" in pairRefusal);
      assert.strictEqual(pairRefusal.error, "orchestration_protocol_incompatible");
      assert.strictEqual(pairRefusal.sdp, "");

      const answer = yield* openVerified({
        ...common,
        frame: frameOf(fixture.frames.answer),
        typ: "answer",
        signer: env.publicKeys,
      });
      assert.strictEqual(answer.sdp, SDP);
      assert.deepStrictEqual(answer.srv, { op: 3, sv: "0.6.0" });

      const revoked = yield* openVerified({
        ...common,
        frame: frameOf(fixture.frames.revoked),
        typ: "answer",
        signer: env.publicKeys,
      });
      assert.ok("error" in revoked);
      assert.strictEqual(revoked.error, "revoked");

      // Under a wrong code, or opened as the other type, nothing opens.
      const reason = yield* openVerified({
        ...common,
        frame: frameOf(fixture.frames.pairAnswer),
        typ: "pair-answer",
        pairingCode: "23456789ABCE",
        signer: pinned,
      }).pipe(Effect.flip);
      assert.strictEqual(reason.reason, "unopened");
      const asAnswer = yield* openVerified({
        ...common,
        frame: frameOf(fixture.frames.answer),
        typ: "pair-answer",
        pairingCode: fixture.code,
        signer: pinned,
      }).pipe(Effect.flip);
      assert.strictEqual(asAnswer.reason, "unopened");
    }),
  );

  it("parses the gateway's pairing link and formats it the same way", () => {
    const fixture = readJson<RustFixture>(RUST_FIXTURE);
    const parsed = parseRtcPairingLink(fixture.link.url);
    assert.strictEqual(parsed._tag, "Valid");
    assert.strictEqual(
      Option.getOrThrow(
        formatRtcPairingLink(fixture.link.webAppUrl, fixture.link.fragment as never),
      ),
      fixture.link.url,
    );
    // Its guest link names the same environment, but is no pairing link.
    const guest = parseRtcPairingLink(fixture.guestLink.url);
    assert.strictEqual(guest._tag, "Guest");
    if (guest._tag !== "Guest" || parsed._tag !== "Valid") return;
    assert.strictEqual(guest.shareId, fixture.guestLink.shareId);
    assert.deepStrictEqual([guest.fragment, guest.keys], [parsed.fragment, parsed.keys]);
  });

  it("agrees with the gateway on labels, service URLs, STUN URLs and host:port", () => {
    const fixture = readJson<RustFixture>(RUST_FIXTURE);
    for (const { input, label } of fixture.labels) {
      assert.strictEqual(Option.getOrNull(decodeLabel(input)), label, JSON.stringify(input));
    }
    for (const { input, href } of fixture.serviceUrls) {
      // The gateway may be stricter than WHATWG, never looser, and stores the same href.
      if (href === null) continue;
      assert.ok(isAllowedRtcServiceUrl(input), input);
      assert.strictEqual(new URL(input).href, href, input);
    }
    for (const { input, problem } of fixture.stunUrls) {
      assert.strictEqual(rtcStunUrlProblem(input) ?? null, problem, input);
    }
    for (const { input, ok } of fixture.hostPorts) {
      assert.strictEqual(isRtcHostPort(input), ok, input);
    }
  });
});
