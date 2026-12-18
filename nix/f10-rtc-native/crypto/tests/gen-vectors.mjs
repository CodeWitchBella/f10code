// Cross-language vectors between f10-rtc-crypto and protocol.ts (WebCrypto + the repo's @hpke/core).
// Keys are random, so regenerating changes vectors.json; the Rust tests read whatever is there.
const USAGE = `Usage:
  node gen-vectors.mjs > vectors.json
    JS → Rust: keys, kids, pairing PSK, ES384 signatures, fixed-ephemeral HPKE seals (Rust must
    produce the same enc/ct), and protocol.ts sealMessage frames (Rust opens and verifies them).
  cargo test -p f10-rtc-crypto   # writes rust-produced.json under target/tmp, prints this command
  node gen-vectors.mjs --check <rust-produced.json>
    Rust → JS: openVerified opens Rust frames, @hpke/core opens Rust seals, WebCrypto verifies Rust
    signatures, and every tampered or forged copy is refused.`;
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const shared = NodeURL.fileURLToPath(new URL("../../../../packages/shared/", import.meta.url));
const require = NodeModule.createRequire(`${shared}package.json`);
const { Aes256Gcm, CipherSuite, DhkemP384HkdfSha384, HkdfSha384 } = require("@hpke/core");
const Effect = await import(NodeURL.pathToFileURL(require.resolve("effect/Effect")).href);
const protocol = await import(NodeURL.pathToFileURL(`${shared}src/rtc/protocol.ts`).href);

const run = (effect) => Effect.runPromise(effect);
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const unhex = (text) => new Uint8Array(Buffer.from(text, "hex"));
const b64 = (text) => new Uint8Array(Buffer.from(text, "base64url"));
const utf8 = (text) => new TextEncoder().encode(text);
const suite = new CipherSuite({
  kem: new DhkemP384HkdfSha384(),
  kdf: new HkdfSha384(),
  aead: new Aes256Gcm(),
});
const ECDSA = { name: "ECDSA", namedCurve: "P-384" };
const ECDH = { name: "ECDH", namedCurve: "P-384" };
const SIGN = { name: "ECDSA", hash: "SHA-384" };

const ENV = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";
const CODE = "23456789ABCD";
const SDP = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";

const party = async () => {
  const keys = await run(protocol.generateRtcKeys({ extractable: true }));
  const jwks = await run(protocol.exportRtcKeys(keys));
  return { keys, jwks };
};
const describeParty = ({ keys, jwks }) => ({
  sigScalar: hex(b64(jwks.sig.d)),
  sigPublic: hex(b64(keys.publicKeys.sig)),
  kemScalar: hex(b64(jwks.kem.d)),
  kemPublic: hex(b64(keys.publicKeys.kem)),
  kid: keys.kid,
  jwks,
});

const payloadFor = (typ, sender) => {
  const base = {
    v: 1,
    env: ENV,
    kid: sender.keys.kid,
    iat: Date.now(),
    nonce: protocol.randomId(),
  };
  const offer = { ...base, typ: "offer", sdp: SDP, reply: protocol.newReplyTopic(), query: "" };
  const answer = {
    ...base,
    typ: "answer",
    re: protocol.randomId(),
    sdp: SDP,
    srv: { op: 3, sv: "0.0.1" },
  };
  switch (typ) {
    case "offer":
      return offer;
    case "pair-offer":
      return { ...offer, typ, keys: sender.keys.publicKeys, label: "Pixel 9" };
    case "answer":
      return answer;
    case "pair-answer":
      return { ...answer, typ, keys: sender.keys.publicKeys, mb: protocol.newMailboxTopic("test") };
  }
  throw new Error(`unknown type ${typ}`);
};

const PARTY_OF = { "pair-offer": [1, 0], offer: [1, 0], "pair-answer": [0, 1], answer: [0, 1] };
const isPairing = (typ) => typ.startsWith("pair-");

const generate = async () => {
  const parties = [await party(), await party()]; // [environment, client]
  const frames = [];
  for (const typ of ["pair-offer", "pair-answer", "offer", "answer"]) {
    const [from, to] = PARTY_OF[typ];
    const payload = payloadFor(typ, parties[from]);
    const frame = await run(
      protocol.sealMessage({
        payload,
        sender: parties[from].keys,
        recipient: parties[to].keys.publicKeys,
        ...(isPairing(typ) ? { pairingCode: CODE } : {}),
      }),
    );
    frames.push({
      typ,
      env: ENV,
      sender: from,
      recipient: to,
      pairingCode: isPairing(typ) ? CODE : null,
      info: hex(protocol.messageInfo(ENV, typ)),
      payload,
      frame: hex(frame),
    });
  }

  const psk = await run(protocol.pairingPsk(CODE));
  const hpke = [];
  for (const [index, mode] of ["base", "psk", "base", "psk"].entries()) {
    const recipient = parties[index % 2];
    const ephemeral = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
    const info = index < 2 ? protocol.messageInfo(ENV, "offer") : utf8("");
    const plaintext = index === 3 ? new Uint8Array() : utf8(`f10 hpke vector ${index}`);
    const recipientPublicKey = await crypto.subtle.importKey(
      "raw",
      b64(recipient.keys.publicKeys.kem),
      ECDH,
      true,
      [],
    );
    const sealed = await suite.seal(
      { recipientPublicKey, info, ekm: ephemeral, ...(mode === "psk" ? { psk } : {}) },
      plaintext,
    );
    const ephemeralJwk = await crypto.subtle.exportKey("jwk", ephemeral.privateKey);
    hpke.push({
      mode,
      recipient: index % 2,
      ephemeralScalar: hex(b64(ephemeralJwk.d)),
      info: hex(info),
      plaintext: hex(plaintext),
      enc: hex(sealed.enc),
      ct: hex(sealed.ct),
    });
  }

  const signatures = [];
  for (const [index, message] of ["", "f10 es384 vector", "x".repeat(3000)].entries()) {
    const signer = parties[index % 2];
    const signature = await crypto.subtle.sign(SIGN, signer.keys.sig.privateKey, utf8(message));
    signatures.push({ signer: index % 2, message: hex(utf8(message)), signature: hex(signature) });
  }

  return {
    source:
      "nix/f10-rtc-native/crypto/tests/gen-vectors.mjs against packages/shared/src/rtc/protocol.ts and @hpke/core",
    pairingCode: CODE,
    pairingPsk: { key: hex(psk.key), id: hex(psk.id) },
    parties: parties.map(describeParty),
    signatures,
    hpke,
    frames,
  };
};

const expectRefused = async (what, promise) => {
  if (
    await promise.then(
      () => true,
      () => false,
    )
  )
    throw new Error(`accepted tampered ${what}`);
};

const check = async (path) => {
  const rust = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  const parties = await Promise.all(
    rust.parties.map(async (jwks) => ({
      jwks,
      keys: await run(protocol.importRtcKeys(jwks)),
    })),
  );
  let checked = 0;
  for (const { signer, message, signature } of rust.signatures) {
    const key = await crypto.subtle.importKey(
      "raw",
      b64(parties[signer].keys.publicKeys.sig),
      ECDSA,
      false,
      ["verify"],
    );
    if (!(await crypto.subtle.verify(SIGN, key, unhex(signature), unhex(message)))) {
      throw new Error("Rust signature refused");
    }
    const flipped = unhex(signature);
    flipped[10] ^= 1;
    if (await crypto.subtle.verify(SIGN, key, flipped, unhex(message))) {
      throw new Error("tampered signature accepted");
    }
    checked += 1;
  }
  const psk = await run(protocol.pairingPsk(rust.pairingCode));
  for (const seal of rust.hpke) {
    const recipientKey = parties[seal.recipient].keys.kem;
    const params = (enc, info) => ({
      recipientKey,
      enc: unhex(enc),
      info: unhex(info),
      ...(seal.mode === "psk" ? { psk } : {}),
    });
    const opened = new Uint8Array(await suite.open(params(seal.enc, seal.info), unhex(seal.ct)));
    if (hex(opened) !== seal.plaintext) throw new Error("Rust seal opened to other bytes");
    const ct = unhex(seal.ct);
    ct[0] ^= 1;
    await expectRefused("ct", suite.open(params(seal.enc, seal.info), ct));
    await expectRefused("info", suite.open(params(seal.enc, `${seal.info}00`), unhex(seal.ct)));
    checked += 1;
  }
  for (const frame of rust.frames) {
    const open = (bytes, pairingCode = frame.pairingCode) =>
      run(
        protocol.openVerified({
          frame: bytes,
          environmentId: frame.env,
          typ: frame.typ,
          recipient: parties[frame.recipient].keys.kem,
          ...(pairingCode === null ? {} : { pairingCode }),
          ...(frame.typ === "pair-offer" ? {} : { signer: parties[frame.sender].keys.publicKeys }),
        }),
      );
    const payload = await open(unhex(frame.frame));
    if (payload.nonce !== frame.nonce || payload.typ !== frame.typ)
      throw new Error("payload differs");
    const tampered = unhex(frame.frame);
    tampered[tampered.length - 1] ^= 1;
    await expectRefused(`${frame.typ} frame`, open(tampered));
    if (frame.pairingCode !== null) {
      await expectRefused(`${frame.typ} code`, open(unhex(frame.frame), "Z3456789ABCD"));
    }
    checked += 1;
  }
  for (const frame of rust.forgedFrames) {
    // Sealed correctly, but signed by a key other than the claimed signer's.
    await expectRefused(
      `${frame.typ} forged signature`,
      run(
        protocol.openVerified({
          frame: unhex(frame.frame),
          environmentId: frame.env,
          typ: frame.typ,
          recipient: parties[frame.recipient].keys.kem,
          signer: parties[frame.sender].keys.publicKeys,
        }),
      ),
    );
    checked += 1;
  }
  console.log(`ok: ${checked} Rust-produced items checked against protocol.ts`);
};

if (process.argv[2] === "--check" && process.argv[3]) await check(process.argv[3]);
else if (process.argv.length > 2) console.error(USAGE);
else process.stdout.write(`${JSON.stringify(await generate(), null, 1)}\n`);
