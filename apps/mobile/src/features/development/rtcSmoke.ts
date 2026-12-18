// Dev-only checks of the F10Rtc native module (modules/f10-rtc) on a device: crypto round trips,
// the key vault across restarts, and a data-channel echo through an answerer that the developer runs (see RtcSmokeScreen).
import type { F10Rtc, F10RtcEvent, F10RtcKeys, F10RtcPeer } from "@t3tools/mobile-f10-rtc-native";
import { NitroModules } from "react-native-nitro-modules";

import { rtcKeyAlias } from "../../rtc/rtcKeyVault";

export interface SmokeResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

type Report = (result: SmokeResult) => void;

const loadRtc = (): F10Rtc | undefined =>
  NitroModules.hasHybridObject("F10Rtc")
    ? NitroModules.createHybridObject<F10Rtc>("F10Rtc")
    : undefined;

const bytes = (text: string) => new TextEncoder().encode(text);
const buffer = (view: Uint8Array): ArrayBuffer =>
  view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
const hex = (data: ArrayBuffer) =>
  Array.from(new Uint8Array(data), (byte) => byte.toString(16).padStart(2, "0")).join("");
const equal = (left: ArrayBuffer, right: Uint8Array) =>
  left.byteLength === right.byteLength &&
  new Uint8Array(left).every((byte, i) => byte === right[i]);

async function check(report: Report, name: string, run: () => Promise<string>) {
  try {
    report({ name, ok: true, detail: await run() });
  } catch (error) {
    report({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function rejects(promise: Promise<unknown>): Promise<boolean> {
  try {
    await promise;
    return false;
  } catch {
    return true;
  }
}

export async function runCryptoSmoke(report: Report) {
  const rtc = loadRtc();
  if (!rtc?.supported) {
    report({ name: "module", ok: false, detail: "F10Rtc is not in this build" });
    return;
  }
  const keys = await rtc.generateKeys();
  const message = buffer(bytes("f10 smoke"));
  await check(report, "keygen", async () => {
    expect(keys.sigPublicKey.byteLength === 97 && keys.kemPublicKey.byteLength === 97, "key size");
    expect(new Uint8Array(keys.sigPublicKey)[0] === 4, "not an uncompressed point");
    return `sig ${hex(keys.sigPublicKey).slice(0, 16)}…`;
  });
  await check(report, "sign/verify", async () => {
    const signature = await rtc.sign(keys, message);
    expect(signature.byteLength === 96, "signature size");
    expect(await rtc.verify(keys.sigPublicKey, message, signature), "valid signature refused");
    const tampered = new Uint8Array(signature.slice(0));
    tampered[5] = (tampered[5] ?? 0) ^ 1;
    expect(!(await rtc.verify(keys.sigPublicKey, message, buffer(tampered))), "tampered accepted");
    expect(
      !(await rtc.verify(keys.sigPublicKey, message, buffer(new Uint8Array(3)))),
      "short accepted",
    );
    return "valid accepted, tampered and short refused";
  });
  await check(report, "seal/open base", async () => {
    const plaintext = bytes("hello over hpke");
    const info = buffer(bytes("f10 info"));
    const sealed = await rtc.hpkeSeal(
      keys.kemPublicKey,
      info,
      undefined,
      undefined,
      buffer(plaintext),
    );
    expect(sealed.enc.byteLength === 97, "enc size");
    const opened = await rtc.hpkeOpen(
      keys,
      sealed.enc,
      info,
      undefined,
      undefined,
      sealed.ciphertext,
    );
    expect(equal(opened, plaintext), "round trip differs");
    const wrongInfo = rtc.hpkeOpen(
      keys,
      sealed.enc,
      buffer(bytes("x")),
      undefined,
      undefined,
      sealed.ciphertext,
    );
    expect(await rejects(wrongInfo), "wrong info opened");
    return `ct ${sealed.ciphertext.byteLength} B`;
  });
  await check(report, "seal/open psk", async () => {
    const plaintext = bytes("psk mode");
    const info = buffer(bytes("f10 info"));
    const psk = buffer(new Uint8Array(32).fill(7));
    const pskId = buffer(bytes("psk-id"));
    const sealed = await rtc.hpkeSeal(keys.kemPublicKey, info, psk, pskId, buffer(plaintext));
    const opened = await rtc.hpkeOpen(keys, sealed.enc, info, psk, pskId, sealed.ciphertext);
    expect(equal(opened, plaintext), "round trip differs");
    const base = rtc.hpkeOpen(keys, sealed.enc, info, undefined, undefined, sealed.ciphertext);
    expect(await rejects(base), "opened without the psk");
    return "round trip ok, base-mode open refused";
  });
  await check(report, "bad input rejects", async () => {
    const empty = buffer(new Uint8Array(0));
    expect(
      await rejects(rtc.hpkeSeal(buffer(new Uint8Array(3)), empty, undefined, undefined, empty)),
      "short key sealed",
    );
    expect(
      await rejects(rtc.hpkeOpen(keys, empty, empty, empty, undefined, empty)),
      "psk without id opened",
    );
    return "rejected, not thrown";
  });
  await check(report, "digest", async () => {
    const sha256 = hex(await rtc.digest("SHA-256", buffer(bytes("abc"))));
    expect(sha256 === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", sha256);
    const sha384 = await rtc.digest("SHA-384", buffer(bytes("abc")));
    expect(sha384.byteLength === 48, "sha-384 size");
    return "SHA-256(abc) matches";
  });
  await check(report, "network fingerprint", async () => rtc.networkFingerprint().slice(0, 16));
}

// The vault checks span app restarts, so each is its own step: store, kill the app, load.
const SMOKE_PREFIX = rtcKeyAlias("smoke-");
const PERSIST_ID = "smoke-persist";
const ORPHAN_ID = "smoke-orphan";
/** Shaped like a real pairing's alias: the smoke cleanup must leave it, and real keys, alone. */
const BYSTANDER_ALIAS = rtcKeyAlias("rtc:smoke-bystander");
const INVALID_ALIASES = [
  "smoke.not-ours",
  rtcKeyAlias(""),
  rtcKeyAlias("a\u0000b"),
  rtcKeyAlias("é"),
];

/** Hex SHA-256 of the signing key: the same key gives the same value across restarts. */
const kidOf = async (rtc: F10Rtc, keys: F10RtcKeys) =>
  hex(await rtc.digest("SHA-256", keys.sigPublicKey)).slice(0, 32);

export type VaultStep =
  | "store"
  | "load"
  | "delete"
  | "plant-orphan"
  | "cleanup"
  | "after-wrap-loss";

export async function runVaultSmoke(report: Report, step: VaultStep) {
  const rtc = loadRtc();
  if (!rtc) {
    report({ name: "module", ok: false, detail: "F10Rtc is not in this build" });
    return;
  }
  const alias = rtcKeyAlias(PERSIST_ID);
  switch (step) {
    case "store":
      await check(report, "vault store", async () => {
        const keys = await rtc.generateKeys();
        await rtc.storeKeys(alias, keys);
        const loaded = await rtc.loadKeys(alias);
        expect(loaded !== undefined, "stored keys did not load");
        const kid = await kidOf(rtc, keys);
        expect((await kidOf(rtc, loaded)) === kid, "loaded keys differ");
        return `kid ${kid}`;
      });
      return;
    case "load":
      await check(report, "vault load", async () => {
        const keys = await rtc.loadKeys(alias);
        expect(keys !== undefined, "no stored keys");
        const signature = await rtc.sign(keys, buffer(bytes("after restart")));
        expect(
          await rtc.verify(keys.sigPublicKey, buffer(bytes("after restart")), signature),
          "loaded keys do not sign",
        );
        return `kid ${await kidOf(rtc, keys)}`;
      });
      return;
    case "delete":
      await check(report, "vault delete", async () => {
        await rtc.deleteKeys(alias);
        expect((await rtc.loadKeys(alias)) === undefined, "deleted keys still load");
        expect(!(await rtc.listKeyAliases()).includes(alias), "deleted alias still listed");
        await rtc.deleteKeys(alias);
        return "gone; deleting again is a no-op";
      });
      return;
    case "plant-orphan":
      await check(report, "vault plant orphan", async () => {
        const keys = await rtc.generateKeys();
        await rtc.storeKeys(rtcKeyAlias(ORPHAN_ID), keys);
        await rtc.storeKeys(BYSTANDER_ALIAS, keys);
        for (const invalid of INVALID_ALIASES) {
          const stored = await rtc.storeKeys(invalid, keys).then(
            () => true,
            () => false,
          );
          expect(!stored, `stored under ${JSON.stringify(invalid)}`);
        }
        return `aliases: ${[...(await rtc.listKeyAliases())].sort().join(", ")}`;
      });
      return;
    case "cleanup":
      await check(report, "vault cleanup", async () => {
        const before = await rtc.listKeyAliases();
        // Only this screen's aliases: the device may hold real pairings' keys.
        const removed = before.filter((name) => name.startsWith(SMOKE_PREFIX) && name !== alias);
        for (const name of removed) await rtc.deleteKeys(name);
        const after = await rtc.listKeyAliases();
        expect(!after.includes(rtcKeyAlias(ORPHAN_ID)), "orphan survived");
        const others = (list: ReadonlyArray<string>) =>
          list
            .filter((name) => !name.startsWith(SMOKE_PREFIX))
            .sort()
            .join(",");
        expect(others(after) === others(before), "touched a non-smoke alias");
        expect(after.includes(alias) === before.includes(alias), "touched the kept alias");
        await rtc.deleteKeys(BYSTANDER_ALIAS);
        return `removed [${removed.join(", ")}], kept [${[...after].sort().join(", ")}]`;
      });
      return;
    // After `adb shell am broadcast -n <package>/com.margelo.nitro.f10rtc.F10RtcVaultDebugReceiver`
    // (Android debug builds) dropped the Keystore wrap key.
    case "after-wrap-loss":
      await check(report, "vault after wrap key loss", async () => {
        expect((await rtc.loadKeys(alias)) === undefined, "keys still load");
        expect(!(await rtc.listKeyAliases()).includes(alias), "unreadable alias still listed");
        const keys = await rtc.generateKeys();
        await rtc.storeKeys(alias, keys);
        const loaded = await rtc.loadKeys(alias);
        expect(loaded !== undefined, "new keys did not load");
        expect((await kidOf(rtc, loaded)) === (await kidOf(rtc, keys)), "loaded keys differ");
        return "missing, then stored and loaded under a new wrap key";
      });
      return;
  }
}

/** A peer whose events are drained into waiters. */
function drainedPeer(rtc: F10Rtc) {
  const seen: F10RtcEvent[] = [];
  const waiters: Array<{
    match: (event: F10RtcEvent) => boolean;
    resolve: (e: F10RtcEvent) => void;
  }> = [];
  let batches = 0;
  const peer: F10RtcPeer = rtc.createPeer(undefined, () => {
    batches++;
    for (const event of peer.takeEvents()) {
      seen.push(event);
      const index = waiters.findIndex((waiter) => waiter.match(event));
      if (index >= 0) waiters.splice(index, 1)[0]?.resolve(event);
    }
  });
  const next = (match: (event: F10RtcEvent) => boolean, what: string, ms = 15_000) =>
    new Promise<F10RtcEvent>((resolve, reject) => {
      const found = seen.findIndex(match);
      if (found >= 0) {
        resolve(seen.splice(found, 1)[0]!);
        return;
      }
      const timer = setTimeout(() => {
        const unclaimed = seen.map((event) => event.failure ?? event.kind).join(", ");
        reject(new Error(`timed out waiting for ${what} (unclaimed: ${unclaimed || "none"})`));
      }, ms);
      waiters.push({
        match,
        resolve: (event) => {
          clearTimeout(timer);
          seen.splice(seen.indexOf(event), 1);
          resolve(event);
        },
      });
    });
  return { peer, next, batches: () => batches };
}

/** Dials the echo answerer at `answererUrl` (POST the offer, get the answer). */
export async function runSendSmoke(report: Report, answererUrl: string) {
  const rtc = loadRtc();
  if (!rtc?.supported) {
    report({ name: "module", ok: false, detail: "F10Rtc is not in this build" });
    return;
  }
  const { peer, next, batches } = drainedPeer(rtc);
  try {
    await check(report, "connect", async () => {
      peer.startGathering();
      await next((event) => event.kind === "gather" && event.complete, "gathering");
      const offer = await peer.finishOffer();
      const response = await fetch(answererUrl, { method: "POST", body: offer });
      expect(response.ok, `answerer said ${response.status}`);
      peer.acceptAnswer(await response.text());
      await next((event) => event.kind === "open" && event.channel === 1, "rpc open");
      peer.openChannel(2);
      await next((event) => event.kind === "open" && event.channel === 2, "http open");
      return "rpc and http open";
    });
    await check(report, "subarray send", async () => {
      const big = new Uint8Array(4096).map((_, i) => i & 0xff);
      const view = big.subarray(10, 20);
      peer.sendBinary(1, view.buffer as ArrayBuffer, view.byteOffset, view.byteLength);
      const echo = await next((event) => event.kind === "message" && event.channel === 1, "echo");
      expect(echo.data !== undefined, "echo was not binary");
      expect(equal(echo.data, view), `echo was ${echo.data.byteLength} B: ${hex(echo.data)}`);
      expect(
        (() => {
          try {
            peer.sendBinary(1, big.buffer as ArrayBuffer, 4090, 10);
            return false;
          } catch {
            return true;
          }
        })(),
        "a view past the end was sent",
      );
      return `sent ${view.byteLength} of ${big.byteLength} B, got exactly them back`;
    });
    await check(report, "text echo", async () => {
      peer.sendText(2, "héllo ✓");
      const echo = await next((event) => event.kind === "message" && event.channel === 2, "echo");
      expect(echo.text === "héllo ✓", `echo was ${JSON.stringify(echo.text ?? echo.data)}`);
      return "UTF-8 text round trip on http";
    });
    await check(report, "batching", async () => {
      const before = batches();
      for (let i = 0; i < 200; i++) peer.sendBinary(1, buffer(new Uint8Array([i & 0xff])), 0, 1);
      for (let i = 0; i < 200; i++) {
        await next((event) => event.kind === "message" && event.channel === 1, `echo ${i}`);
      }
      return `200 echoes in ${batches() - before} JS batches`;
    });
    await check(report, "selected path", async () => {
      const path = await peer.selectedPath();
      return path
        ? `${path.local.type} ${path.local.address} → ${path.remote.type} ${path.remote.address}`
        : "no stats yet";
    });
    await check(report, "close", async () => {
      peer.close();
      await next((event) => event.kind === "closed", "closed");
      return "closed";
    });
  } finally {
    peer.dispose();
  }
}

/**
 * A JS reload's new runtime takes the loopback bridge over: the old runtime is simulated by a
 * callback that never drains, holding one unanswered request.
 */
export async function runBridgeSmoke(report: Report) {
  const rtc = loadRtc();
  if (!rtc?.supported) {
    report({ name: "module", ok: false, detail: "F10Rtc is not in this build" });
    return;
  }
  let staleNotified = false;
  const port = rtc.bridgeStart(() => {
    staleNotified = true;
  });
  const secret = rtc.bridgeRegister("env", "smoke");
  const url = `http://127.0.0.1:${port}/${secret}`;
  try {
    await check(report, "bridge takeover", async () => {
      const stale = fetch(`${url}/api/assets/stale`);
      const deadline = Date.now() + 5_000;
      while (!staleNotified && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(staleNotified, "the first runtime was never notified");

      const body = buffer(bytes("bridge ok"));
      const paths: Array<string | undefined> = [];
      let chunked = false;
      rtc.bridgeStart(() => {
        for (const event of rtc.bridgeTakeEvents()) {
          if (event.kind === "request") {
            paths.push(event.path);
            rtc.bridgeRespond(event.request, 200, "content-type: text/plain");
          } else if (event.kind === "pull" && !chunked) {
            chunked = true;
            rtc.bridgeChunk(event.request, body, 0, body.byteLength);
          } else if (event.kind === "pull") {
            rtc.bridgeEnd(event.request, false);
          }
        }
      });
      const staleResponse = await stale;
      expect(staleResponse.status === 502, `stale request got ${staleResponse.status}`);
      const fresh = await fetch(`${url}/api/assets/fresh`);
      const text = await fresh.text();
      expect(fresh.status === 200 && text === "bridge ok", `fresh got ${fresh.status} ${text}`);
      expect(
        paths.join() === "/api/assets/fresh",
        `the new runtime saw ${paths.join() || "nothing"}`,
      );
      return "stale request ended with 502; the new runtime is notified";
    });
  } finally {
    rtc.bridgeUnregister(secret);
    await rtc.bridgeStop();
  }
}
